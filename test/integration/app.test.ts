import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, type AppDeps } from "../../src/app.js";
import { createMetrics } from "../../src/lib/metrics.js";
import { migrate } from "../../src/lib/migrate.js";
import { ApiKeyRepository } from "../../src/modules/auth/repository.js";
import { BugRepository } from "../../src/modules/bugs/repository.js";
import { processBug, type TicketWorkerDeps } from "../../src/modules/bugs/worker.js";
import { noLlm } from "../../src/modules/llm/claude.js";
import { SessionRepository } from "../../src/modules/sessions/repository.js";
import { processSession } from "../../src/modules/sessions/worker.js";
import { LinearTracker } from "../../src/modules/trackers/linear.js";
import { checkoutSession } from "../fixtures/session.js";
import { inject } from "../inject.js";

const adminUrl = process.env.DATABASE_URL;
const dbName = `stk_test_${process.pid}_${Date.now()}`;
const silent = { warn() {}, error() {} };
const SALT = "test-salt-0123456789";
const config: AppDeps["config"] = {
  LOG_LEVEL: "silent",
  RATE_LIMIT_PER_MINUTE: 1000,
  INGEST_RATE_LIMIT_PER_MINUTE: 10_000,
  TRUST_PROXY: false,
  CORS_ORIGINS: [],
  USER_HASH_SALT: SALT,
  MAX_EVENTS_PER_CHUNK: 50,
  MAX_CHUNKS_PER_SESSION: 5,
};

/** An in-memory Linear GraphQL API: issues keyed by the client-chosen id, so a repeat create is visible. */
function fakeLinear() {
  const issues = new Map<string, { id: string; identifier: string; url: string; teamId: string; title: string; description: string }>();
  let down = false;
  let calls = 0;
  const fetchImpl: typeof fetch = (_url, init) => {
    calls++;
    if (down) return Promise.resolve(new Response("{}", { status: 503 }));
    const { query, variables } = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
      query: string;
      variables: { id?: string; input?: Record<string, string> };
    };
    const reply = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
    if (query.startsWith("query")) {
      const issue = issues.get(variables.id!);
      return issue ? reply({ data: { issue } }) : reply({ data: null, errors: [{ message: "Entity not found: Issue" }] }, 400);
    }
    const input = variables.input!;
    const identifier = `ENG-${issues.size + 1}`;
    const issue = {
      id: input.id!,
      identifier,
      url: `https://linear.app/acme/issue/${identifier}`,
      teamId: input.teamId!,
      title: input.title!,
      description: input.description!,
    };
    issues.set(issue.id, issue);
    return reply({ data: { issueCreate: { success: true, issue } } });
  };
  return {
    issues,
    tracker: new LinearTracker({ apiKey: "lin_test", url: "https://linear.test/graphql", timeoutMs: 1000, fetchImpl }),
    setDown: (d: boolean) => (down = d),
    calls: () => calls,
  };
}

describe.skipIf(!adminUrl)("session to ticket: ingest, analysis, bugs and filing (Postgres)", () => {
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: ReturnType<typeof buildApp>;
  let sessions: SessionRepository;
  let bugs: BugRepository;
  let key: string;
  let otherKey: string;
  const linear = fakeLinear();

  const auth = (k: string) => ({ authorization: `Bearer ${k}` });
  const post = (url: string, payload: object, k = key, headers: Record<string, string> = {}) =>
    inject(app, { method: "POST", url, headers: { ...auth(k), ...headers }, payload });
  const get = (url: string, k = key) => inject(app, { url, headers: auth(k) });
  const ticketDeps = (over: Partial<TicketWorkerDeps> = {}): TicketWorkerDeps => ({
    repo: bugs,
    llm: noLlm,
    trackers: { linear: linear.tracker },
    metrics: createMetrics(),
    log: silent,
    maxAttempts: 3,
    random: () => 0,
    ...over,
  });
  /** Runs both worker jobs in-process until their queues are empty. idleMs 0 treats every open session as idle. */
  const drain = async (o: { idleMs?: number; tickets?: TicketWorkerDeps } = {}) => {
    const sessionDeps = { repo: sessions, metrics: createMetrics(), log: silent, maxAttempts: 3, random: () => 0 };
    for (let i = 0; i < 50; i++) {
      const s = await sessions.claim(20, o.idleMs ?? 3_600_000, 60_000);
      const b = await bugs.claim(20, 60_000);
      if (!s.length && !b.length) return;
      await Promise.all([...s.map((x) => processSession(x, sessionDeps)), ...b.map((x) => processBug(x, o.tickets ?? ticketDeps()))]);
    }
    throw new Error("queues did not drain");
  };
  let seq = 0;
  const createProject = async (body: object = {}, k = key) => {
    const res = await post("/v1/projects", { name: `app-${++seq}`, ...body }, k);
    expect(res.statusCode).toBe(201);
    const p = res.json() as { id: number; ingestKey: string };
    return { id: p.id, ingestKey: p.ingestKey };
  };
  /** Sends the checkout fixture as two chunks, the last one marked as the end of the session. */
  const record = async (ingestKey: string, sessionId: string, o: { end?: boolean; userId?: string } = {}) => {
    const events = checkoutSession();
    for (const [i, chunk] of [events.slice(0, 6), events.slice(6)].entries()) {
      const res = await post(
        "/v1/ingest",
        { sessionId, seq: i, events: chunk, userId: o.userId, end: i === 1 && (o.end ?? true) },
        ingestKey,
      );
      expect(res.statusCode).toBe(202);
    }
  };

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: adminUrl });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    // DROP DATABASE ... WITH (FORCE) in afterAll kills any backend still open; don't let that crash the run.
    for (const p of [admin, pool]) p.on("error", () => {});
    expect(await migrate(pool)).toEqual(["001_init.sql", "002_idempotency.sql"]);
    const keys = new ApiKeyRepository(pool);
    key = await keys.create("test");
    otherKey = await keys.create("other");
    sessions = new SessionRepository(pool, { userHashSalt: SALT, maxChunks: config.MAX_CHUNKS_PER_SESSION });
    bugs = new BugRepository(pool);
    app = buildApp({ config, pool, trackers: { linear: true, jira: false } });
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  it("requires a valid key, validates projects and scopes them to their key", async () => {
    expect((await inject(app, "/v1/projects")).statusCode).toBe(401);
    expect((await get("/v1/projects", "stk_wrong")).statusCode).toBe(401);
    expect((await post("/v1/projects", { name: "j", tracker: { type: "jira", projectKey: "WEB" } })).json()).toEqual({
      error: "This deployment has no jira credentials configured",
    });
    expect((await post("/v1/projects", { name: "j", tracker: { type: "jira", projectKey: 'WEB" OR 1=1' } })).statusCode).toBe(400);
    expect((await post("/v1/projects", { name: "x", minSessions: 0 })).statusCode).toBe(400);
    const p = await createProject({ tracker: { type: "linear", teamId: "team-1" } });
    expect(p.ingestKey).toMatch(/^pk_/);
    const listed = await get("/v1/projects");
    expect(listed.json()).toMatchObject({ limit: 20, projects: [{ id: p.id, tracker: "linear", trackerTarget: "team-1" }] });
    expect(listed.body).not.toContain("pk_");
    expect((await post("/v1/projects", { name: `app-${seq}` })).statusCode).toBe(409);
    expect((await get(`/v1/projects/${p.id}`, otherKey)).statusCode).toBe(404);
    expect((await get(`/v1/projects/${p.id}/bugs`, otherKey)).statusCode).toBe(404);
    expect((await get("/v1/projects/abc")).statusCode).toBe(404);
  });

  it("replays an idempotent project create without creating or revealing a second ingest key", async () => {
    const h = { "idempotency-key": "create-proj-1" };
    const first = await post("/v1/projects", { name: "idem" }, key, h);
    const again = await post("/v1/projects", { name: "idem" }, key, h);
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(201);
    expect(again.json().id).toBe(first.json().id);
    expect(again.json().ingestKey).toBeUndefined();
  });

  it("accepts chunks only with an ingest key, dedupes retries and stores only a hashed user id", async () => {
    const p = await createProject();
    const chunk = { sessionId: "sess-ingest-1", seq: 0, events: checkoutSession().slice(0, 3), userId: "user-42@acme.test" };
    expect((await post("/v1/ingest", chunk, key)).statusCode).toBe(401);
    expect((await post("/v1/ingest", chunk, "pk_wrong")).statusCode).toBe(401);
    expect((await post("/v1/ingest", { ...chunk, sessionId: "../x" }, p.ingestKey)).statusCode).toBe(400);
    expect((await post("/v1/ingest", { ...chunk, events: Array(51).fill(chunk.events[0]) }, p.ingestKey)).statusCode).toBe(400);
    expect((await post("/v1/ingest", { ...chunk, seq: 5 }, p.ingestKey)).statusCode).toBe(400);
    expect((await post("/v1/ingest", chunk, p.ingestKey)).json()).toEqual({ status: "stored" });
    expect((await post("/v1/ingest", chunk, p.ingestKey)).json()).toEqual({ status: "duplicate" });
    // The ingest key is write-only: it cannot read anything.
    expect((await get(`/v1/projects/${p.id}/bugs`, p.ingestKey)).statusCode).toBe(401);
    const { rows } = await pool.query<{ chunks: number; events: number; user_hash: string }>(
      "SELECT chunks, events, user_hash FROM sessions WHERE external_id = 'sess-ingest-1'",
    );
    expect(rows[0]).toMatchObject({ chunks: 1, events: 3 });
    expect(rows[0]!.user_hash).toMatch(/^[0-9a-f]{64}$/);
    const dump = await pool.query("SELECT row_to_json(s)::text AS t FROM sessions s");
    expect(JSON.stringify(dump.rows)).not.toContain("user-42");
  });

  it("files one Linear ticket per bug once enough sessions hit it, and keeps no raw recording", async () => {
    const p = await createProject({ tracker: { type: "linear", teamId: "team-eng" }, minSessions: 2 });
    await record(p.ingestKey, "sess-flow-a", { userId: "u1" });
    await drain();
    let list = (await get(`/v1/projects/${p.id}/bugs`)).json() as {
      bugs: { kind: string; sessions: number; ticket: { status: string } }[];
    };
    expect(list.bugs.map((b) => b.kind).sort()).toEqual(["dead_click", "js_error", "network_error", "rage_click"]);
    expect(list.bugs.every((b) => b.sessions === 1 && b.ticket.status === "waiting")).toBe(true);
    expect(linear.issues.size).toBe(0);

    await record(p.ingestKey, "sess-flow-b", { userId: "u2" });
    await drain();
    list = (await get(`/v1/projects/${p.id}/bugs`)).json();
    expect(list.bugs.every((b) => b.sessions === 2 && b.ticket.status === "filed")).toBe(true);
    expect(linear.issues.size).toBe(4);
    const issue = [...linear.issues.values()].find((i) => i.title.startsWith("JavaScript error"))!;
    expect(issue).toMatchObject({ teamId: "team-eng" });
    expect(issue.description).toContain("**Steps to reproduce**");
    expect(issue.description).not.toContain("4111");

    const bug = (list.bugs as unknown as { id: number; kind: string }[]).find((b) => b.kind === "js_error")!;
    const detail = await get(`/v1/bugs/${bug.id}`);
    expect(detail.json()).toMatchObject({ sessions: 2, ticket: { status: "filed", url: issue.url, draft: { severity: "high" } } });
    expect(detail.json().evidence).toHaveLength(2);
    expect(detail.body).not.toContain("4111");
    expect((await get(`/v1/bugs/${bug.id}`, otherKey)).statusCode).toBe(404);
    const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM session_chunks");
    expect(rows[0]!.n).toBe(1); // only the unended session from the ingest test

    // A third session adds to the bugs but files nothing new; a chunk for an analyzed session is refused.
    await record(p.ingestKey, "sess-flow-c");
    await drain();
    expect(linear.issues.size).toBe(4);
    expect(
      (await post("/v1/ingest", { sessionId: "sess-flow-c", seq: 4, events: checkoutSession().slice(0, 1) }, p.ingestKey)).statusCode,
    ).toBe(409);
  });

  it("analyzes a session once it goes idle, and drafts without filing when the project has no tracker", async () => {
    const p = await createProject();
    await record(p.ingestKey, "sess-idle-1", { end: false });
    await drain();
    expect((await get(`/v1/projects/${p.id}/bugs`)).json().bugs).toEqual([]);
    await drain({ idleMs: 0 });
    const list = (await get(`/v1/projects/${p.id}/bugs`)).json() as { bugs: { ticket: { status: string; draft: { title: string } } }[] };
    expect(list.bugs).toHaveLength(4);
    expect(list.bugs.every((b) => b.ticket.status === "drafted" && b.ticket.draft.title.length > 0)).toBe(true);
  });

  it("counts concurrent sessions hitting the same bug exactly once each", async () => {
    const p = await createProject({ minSessions: 100 });
    await Promise.all(Array.from({ length: 8 }, (_, i) => record(p.ingestKey, `sess-race-${i}`)));
    const claimed = await sessions.claim(20, 3_600_000, 60_000);
    expect(claimed).toHaveLength(8);
    const d = { repo: sessions, metrics: createMetrics(), log: silent, maxAttempts: 3 };
    await Promise.all(claimed.map((s) => processSession(s, d)));
    const list = (await get(`/v1/projects/${p.id}/bugs`)).json() as { bugs: { sessions: number; occurrences: number }[] };
    expect(list.bugs).toHaveLength(4);
    expect(list.bugs.every((b) => b.sessions === 8 && b.occurrences === 8)).toBe(true);
  });

  it("lets only the current lease holder record an analysis", async () => {
    const p = await createProject();
    await record(p.ingestKey, "sess-lease-1");
    const [first] = await sessions.claim(1, 3_600_000, 60_000);
    await pool.query("UPDATE sessions SET locked_until = now() - interval '1 second' WHERE id = $1", [first!.id]);
    const [second] = await sessions.claim(1, 3_600_000, 60_000);
    expect(second).toMatchObject({ id: first!.id, attempts: 2 });
    const signals = (await import("../../src/modules/sessions/analyze.js")).analyze(await sessions.events(first!.id)).signals;
    expect(await sessions.complete(first!, signals)).toBe(false);
    expect(await sessions.complete(second!, signals)).toBe(true);
    const list = (await get(`/v1/projects/${p.id}/bugs`)).json() as { bugs: { sessions: number }[] };
    expect(list.bugs.every((b) => b.sessions === 1)).toBe(true);
  });

  it("retries a tracker outage with backoff, gives up after the last attempt, and never double-files on recovery", async () => {
    const p = await createProject({ tracker: { type: "linear", teamId: "team-ops" } });
    await record(p.ingestKey, "sess-down-1");
    linear.setDown(true);
    const before = linear.calls();
    await drain();
    linear.setDown(false);
    const list = (await get(`/v1/projects/${p.id}/bugs`)).json() as { bugs: { id: number; ticket: { status: string; error: string } }[] };
    expect(list.bugs.every((b) => b.ticket.status === "failed" && b.ticket.error === "Linear returned 503")).toBe(true);
    expect(linear.calls() - before).toBe(4 * 3); // 4 bugs, 3 attempts, the first call of each fails

    // An operator re-queues one; it files once, and a replay of the same bug finds the existing issue.
    const id = list.bugs[0]!.id;
    await pool.query("UPDATE bugs SET ticket_status = 'pending', attempts = 0 WHERE id = $1", [id]);
    const size = linear.issues.size;
    await drain();
    await pool.query("UPDATE bugs SET ticket_status = 'pending', attempts = 0 WHERE id = $1", [id]);
    await drain();
    expect(linear.issues.size).toBe(size + 1);
    expect((await get(`/v1/bugs/${id}`)).json().ticket.status).toBe("filed");
  });

  it("caps chunks per session", async () => {
    const p = await createProject();
    for (let i = 0; i < 5; i++)
      expect(
        (await post("/v1/ingest", { sessionId: "sess-cap-1", seq: i, events: checkoutSession().slice(0, 1) }, p.ingestKey)).statusCode,
      ).toBe(202);
    await pool.query("UPDATE sessions SET chunks = 5 WHERE external_id = 'sess-cap-1'");
    expect(
      (await post("/v1/ingest", { sessionId: "sess-cap-1", seq: 4, events: checkoutSession().slice(0, 1) }, p.ingestKey)).statusCode,
    ).toBe(413);
  });

  it("reports readiness and metrics", async () => {
    expect((await inject(app, "/readyz")).json()).toEqual({ status: "ready" });
    const metrics = await inject(app, "/metrics");
    expect(metrics.body).toContain("ingest_chunks_total");
    expect(metrics.body).toContain('dependency_up{dependency="postgres"} 1');
  });
});
