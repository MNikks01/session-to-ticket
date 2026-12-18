# Session to Ticket

Turns session recordings into bug tickets. The browser streams rrweb events in; a worker reads each finished session, finds the moments users hit a bug (rage clicks, dead clicks, JavaScript errors, failed requests), groups them across sessions, and files one Linear or Jira ticket per bug with the steps that led to it. Claude writes the ticket when a key is set.

![session-to-ticket demo](docs/demo.gif)

## Features

- **Ingest:** `POST /v1/ingest` takes rrweb event chunks `{sessionId, seq, events, userId?, end?}` with the project's public ingest key. The key is write-only, a retried chunk is stored once, and a session is analyzed when its last chunk says `end` or after `SESSION_IDLE_MS` without chunks.
- **Signals**, found by a pure analyzer (`src/modules/sessions/analyze.ts`):
  - **Rage click:** 3+ clicks on one element or spot within a second.
  - **Dead click:** a click on a non-field element with no DOM change, navigation, input or request within 1.5 s.
  - **JavaScript error:** rrweb's console plugin at `error`, or a custom `error` event.
  - **Failed request:** 5xx or network error, from rrweb's network plugin or a custom `network` event.
- **Grouping:** one bug per project and fingerprint (signal kind, page template, element label or masked message). Pages are templated (`/orders/123` → `/orders/:id`), and messages have numbers, ids, URLs and quoted values masked.
- **Threshold:** a project files a ticket only once `minSessions` sessions hit the bug, to keep one-off noise out of the tracker.
- **Tickets:** a title, summary, steps to reproduce, expected and actual behavior and severity. Claude writes them with structured output; without a key, or if the model fails, a template writes them. Linear gets Markdown with everything from the page escaped; Jira gets Atlassian Document Format.
- **Idempotent filing:** Linear issues are created under a UUID derived from the bug, so a retry finds the first one. Jira issues carry a per-bug label, searched before creating.
- **No tracker:** a project with `"tracker": {"type": "none"}`, or one this deployment has no credentials for, gets drafts readable through the API.

| Endpoint                                 | Auth              | Purpose                                                                       |
| ---------------------------------------- | ----------------- | ----------------------------------------------------------------------------- |
| `POST /v1/projects`                      | Bearer API key    | Create a project; returns its ingest key once. `Idempotency-Key` supported    |
| `GET /v1/projects`, `/v1/projects/:id`   | Bearer API key    | Your projects, paginated                                                      |
| `GET /v1/projects/:id/bugs?limit&offset` | Bearer API key    | Bugs, latest first, with ticket status, draft and link                        |
| `GET /v1/bugs/:id`                       | Bearer API key    | One bug with the steps from its 3 latest sessions                             |
| `POST /v1/ingest`                        | Bearer ingest key | One rrweb chunk from the browser (202)                                        |
| `GET /healthz`, `/readyz`, `/metrics`    | no                | Liveness, DB readiness, Prometheus (worker: `:9091/healthz`, `:9091/metrics`) |

## Run

```bash
cp .env.example .env          # set POSTGRES_PASSWORD, USER_HASH_SALT, CORS_ORIGINS; optionally LINEAR_API_KEY, JIRA_*, ANTHROPIC_API_KEY
docker compose up -d --build  # postgres, api on :3000, worker
docker compose exec api node dist/keys.js my-team   # prints an API key once
curl -X POST localhost:3000/v1/projects -H "authorization: Bearer stk_..." -H "content-type: application/json" \
  -d '{"name":"web","tracker":{"type":"linear","teamId":"<team uuid>"},"minSessions":3}'
```

In the recorded app, send rrweb's events in batches with the returned `pk_...` key:

```js
import { record } from "rrweb";
const sessionId = crypto.randomUUID(),
  buf = [];
let seq = 0;
record({ emit: (e) => buf.push(e), maskAllInputs: true });
const flush = (end = false) =>
  buf.length &&
  fetch("https://<host>/v1/ingest", {
    method: "POST",
    keepalive: true,
    headers: { authorization: "Bearer pk_...", "content-type": "application/json" },
    body: JSON.stringify({ sessionId, seq: seq++, events: buf.splice(0), end }),
  });
setInterval(flush, 5000);
addEventListener("pagehide", () => flush(true));
```

Development needs Node 24, pnpm 12 and Docker:

```bash
pnpm install && pnpm lint && pnpm typecheck && pnpm build
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm test   # integration tests skip without it
k6 run -e API_KEY=stk_... load/k6.js   # raise RATE_LIMIT_PER_MINUTE and INGEST_RATE_LIMIT_PER_MINUTE for one load-test IP
```

## Tech

TypeScript (ESM, strict), Express 5 with helmet, express-rate-limit and pino-http, Postgres 17, the Anthropic TypeScript SDK, zod, prom-client, Vitest + supertest, k6. The API and the worker share one image. The worker takes both jobs (analyze a session, file a ticket) from Postgres with `FOR UPDATE SKIP LOCKED`, so replicas are safe.

```
src/modules/sessions/  ingest route, rrweb reading and the analyzer, session queue and analysis job
src/modules/bugs/      bug routes, ticket queue, drafts (template, Markdown, ADF) and the filing job
src/modules/trackers/  Linear (GraphQL) and Jira Cloud (REST v3) behind one Tracker interface
src/modules/llm/       Claude ticket drafting
src/modules/projects/  projects, ingest keys and tracker targets
src/modules/auth/, health/   hashed API keys; /healthz, /readyz, /metrics
src/lib/               Express setup, pool, migrations, lifecycle, metrics, idempotency, error tracking
ops/prometheus/        scrape config, p95/p99 recording rules, alerts
scripts/               smoke.sh, backup.sh, restore.sh, backup-restore-test.sh
```

**Type safety:** strict with `noUncheckedIndexedAccess`; typescript-eslint type-checked rules; every query has a typed row; zod validates env, inputs, rrweb events, tracker and model replies. rrweb data is read through type guards, with no `as` casts.

**Reliability:**

- **Transactions and races:** a chunk upserts and locks its session row, so it can't race the worker claiming it; a chunk for an analyzed session gets 409. An analysis records all its bugs and deletes the raw chunks in one transaction. Concurrent sessions hitting one bug are counted exactly once each (tested with 8 in parallel). A job records its result only if it still holds the lease (checked by attempt number).
- **Retries:** analysis and filing retry with exponential backoff up to `JOB_MAX_ATTEMPTS` (5). Only timeouts, connection errors, 429 and 5xx from trackers are retried. Claude calls retry twice in the SDK.
- **Timeouts:** trackers 15 s, Claude 120 s, SQL statements 10 s; HTTP server request, header and keep-alive timeouts.
- **Shutdown:** the API fails readiness, drains, closes sockets and the pool under a hard deadline. The worker stops claiming, finishes in-flight jobs, then exits; a job cut off keeps its lease and is reclaimed.
- **Database pool:** the API keeps up to 10 connections and the worker up to `WORKER_CONCURRENCY + 2` (6). Keep API replicas × 10 + workers × 6 below Postgres `max_connections`.

**Monitoring:** per-route latency, `dependency_up` and latency for Postgres, Anthropic, Linear and Jira, `ingest_chunks_total`, `sessions_analyzed_total`, `signals_total{kind}`, `tickets_total{outcome}`, queue backlogs and the worker's last loop. Alerts: API or worker down, 5xx above 2%, p99 above 1 s, failing dependency, stalled worker, backlog, more than 10% of tickets failing. Start Prometheus with `docker compose --profile monitoring up` (port 9090). Set `SENTRY_DSN` to report this service's own 5xx errors and crashes. In production watch `ApiDown` (chunks are lost while it is down), `job_queue_backlog{queue="sessions"}` and `TicketsFailing`.

**Backups, staging and rollback:** `scripts/backup.sh` / `restore.sh` wrap `pg_dump` / `pg_restore`, and `backup-restore-test.sh` restores into a scratch database and compares row counts. `scripts/smoke.sh <base-url> <api-key>` creates a project (with an idempotent retry), sends a session with rage clicks and an error, and waits for two drafted bugs. CI runs both against the Compose stack, then checks a graceful stop exits 0. Images are tagged with the git SHA; migrations are additive, so the previous image still runs.

**Security and privacy:**

- **Keys:** API keys and ingest keys are random and stored as SHA-256. The ingest key is write-only, so the one shipped to browsers reads nothing. Every read is scoped to the key's own projects.
- **What is stored:** raw chunks only until the session is analyzed, then deleted. Bugs keep only page templates (no query strings or fragments), element labels and masked messages. Typed values are never read, and end-user ids are kept only as a salted SHA-256.
- **Output:** Markdown in Linear tickets is escaped, so a page label can't inject links or images; Jira gets structured ADF. Jira project keys are validated before they go into JQL.
- **LLM input:** the model sees only the structured evidence, wrapped and escaped as untrusted data.
- **HTTP:** helmet headers; CORS limited to `CORS_ORIGINS` (the recorded sites); per-IP limits, a per-ingest-key limit and a stricter admin limit; 5 MB body limit on ingest and 64 KB elsewhere; authorization and idempotency headers redacted from logs; one error handler hides 5xx details. Tracker calls don't follow redirects.
- **Runtime and CI:** non-root, read-only containers with all capabilities dropped; CI runs `pnpm audit`, the circular-dependency check, lint, typecheck, build, tests against Postgres, `promtool`, the end-to-end stack check and a Trivy scan of the SHA-tagged image. CodeQL and Dependabot are on.

**Measured** on an M-series laptop, API and worker on the host, Postgres in Docker. The load was 300 ingest chunks/s (50 events each) plus 20 users reading bug lists, for 40 s: 19,721 requests, 0 errors, p95 4.3 ms for ingest and 3.2 ms for reads. The worker (concurrency 8) analyzed the 1,104 sessions that ended during the run as they came in.

## Tradeoffs

- **Heuristics, not a model, find bugs.** Rage and dead clicks are timing rules, so a slow but working button can look dead. The thresholds are constants in `analyze.ts`.
- **No browser SDK.** The recorded app runs rrweb itself and posts chunks (snippet above). No replay viewer either: the ticket carries the steps, not a video.
- **Jira deduplication relies on search.** Jira's search index is eventually consistent, so a crash in the second between creating an issue and recording it could file a duplicate. Linear's client-chosen ids don't have this gap.
- **One tracker credential per deployment**, shared by its projects (each project picks its team or project key).
- **The live Claude, Linear and Jira calls were not run here** because no keys were available. They are covered by tests against fake APIs.
- **No reopen or sync** with the tracker after filing: a closed ticket stays closed even if the bug comes back.
- **No retention job** for `sessions` and `bug_sessions` rows (raw recordings are deleted after analysis).
- **In-memory rate limits** apply per instance.
