import { createServer } from "node:http";
import pino from "pino";
import { loadConfig } from "./config.js";
import { initErrorTracking } from "./lib/errors.js";
import { closeServer, installShutdown } from "./lib/lifecycle.js";
import { createMetrics } from "./lib/metrics.js";
import { migrate } from "./lib/migrate.js";
import { createPool } from "./lib/pool.js";
import { BugRepository } from "./modules/bugs/repository.js";
import { processBug } from "./modules/bugs/worker.js";
import { ClaudeLlm, noLlm } from "./modules/llm/claude.js";
import { SessionRepository } from "./modules/sessions/repository.js";
import { processSession } from "./modules/sessions/worker.js";
import { JiraTracker } from "./modules/trackers/jira.js";
import { LinearTracker } from "./modules/trackers/linear.js";

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
initErrorTracking({ dsn: config.SENTRY_DSN, environment: config.APP_ENV, release: config.GIT_SHA });
// Each job holds at most one connection at a time (a transaction); two spare for claims and backlog counts.
const pool = createPool(
  { ...config, DB_POOL_MAX: Math.min(config.DB_POOL_MAX, config.WORKER_CONCURRENCY + 2) },
  log,
  "session-to-ticket-worker",
);
await migrate(pool);
const metrics = createMetrics();
const sessions = new SessionRepository(pool, { userHashSalt: config.USER_HASH_SALT, maxChunks: config.MAX_CHUNKS_PER_SESSION });
const bugs = new BugRepository(pool);
const llm = config.ANTHROPIC_API_KEY ? new ClaudeLlm(config.ANTHROPIC_API_KEY, config.DRAFT_MODEL, config.LLM_TIMEOUT_MS) : noLlm;
if (!llm.enabled) log.warn("ANTHROPIC_API_KEY is not set: tickets use the template draft");
const trackers = {
  linear: config.LINEAR_API_KEY
    ? new LinearTracker({ apiKey: config.LINEAR_API_KEY, url: config.LINEAR_API_URL, timeoutMs: config.TRACKER_TIMEOUT_MS })
    : undefined,
  jira:
    config.JIRA_BASE_URL && config.JIRA_EMAIL && config.JIRA_API_TOKEN
      ? new JiraTracker({
          baseUrl: config.JIRA_BASE_URL,
          email: config.JIRA_EMAIL,
          token: config.JIRA_API_TOKEN,
          timeoutMs: config.TRACKER_TIMEOUT_MS,
        })
      : undefined,
};
const sessionDeps = { repo: sessions, metrics, log, maxAttempts: config.JOB_MAX_ATTEMPTS };
const ticketDeps = { repo: bugs, llm, trackers, metrics, log, maxAttempts: config.JOB_MAX_ATTEMPTS };
// Leases outlive the slowest job: analysis is local work on at most MAX_CHUNKS chunks; a ticket is the model call
// (with the SDK's 2 retries) plus two tracker calls.
const sessionLeaseMs = 120_000;
const ticketLeaseMs = config.LLM_TIMEOUT_MS * 3 + config.TRACKER_TIMEOUT_MS * 2 + 30_000;

let lastLoop = Date.now();
const stop = new AbortController();

const health = createServer((req, res) => {
  void (async () => {
    if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": metrics.registry.contentType }).end(await metrics.registry.metrics());
      return;
    }
    if (req.url !== "/healthz") return void res.writeHead(404).end();
    // Unhealthy if the loop has not polled for a minute (or 20 poll intervals, if longer).
    const stalled = Date.now() - lastLoop > Math.max(60_000, config.POLL_INTERVAL_MS * 20);
    res.writeHead(stalled ? 503 : 200, { "content-type": "application/json" }).end(JSON.stringify({ status: stalled ? "stalled" : "ok" }));
  })();
});
health.listen(config.WORKER_PORT, config.HOST);

const inFlight = new Set<Promise<void>>();
let loopDone: Promise<void> = Promise.resolve();
installShutdown(log, config.SHUTDOWN_TIMEOUT_MS, [
  // Stop claiming, let in-flight jobs finish and record their results, then release resources.
  // Jobs cut off by the deadline keep their lease and are picked up again once it expires.
  async () => {
    stop.abort();
    await loopDone;
    await Promise.allSettled(inFlight);
  },
  () => closeServer(health),
  () => pool.end(),
]);

function start(p: Promise<void>, what: object) {
  const tracked = p
    .catch((err: unknown) => log.error({ err, ...what }, "job failed to record; it will be retried after its lease"))
    .finally(() => {
      inFlight.delete(tracked);
      wake(); // a slot is free: claim the next job now rather than at the next poll
    });
  inFlight.add(tracked);
}

let wake = () => {};
let lastBacklog = 0;

async function tick() {
  // Analysis first: it is fast and feeds the ticket queue. Tickets take whatever slots are left.
  let free = config.WORKER_CONCURRENCY - inFlight.size;
  const claimedSessions = free > 0 ? await sessions.claim(free, config.SESSION_IDLE_MS, sessionLeaseMs) : [];
  for (const s of claimedSessions) start(processSession(s, sessionDeps), { sessionId: s.id });
  free = config.WORKER_CONCURRENCY - inFlight.size;
  const claimedBugs = free > 0 ? await bugs.claim(free, ticketLeaseMs) : [];
  for (const b of claimedBugs) start(processBug(b, ticketDeps), { bugId: b.id });
  // Counting the queues is the costly part of a tick, so it runs once per poll interval, not once per claim.
  if (Date.now() - lastBacklog >= config.POLL_INTERVAL_MS) {
    lastBacklog = Date.now();
    metrics.queueBacklog.set({ queue: "sessions" }, await sessions.backlog(config.SESSION_IDLE_MS));
    metrics.queueBacklog.set({ queue: "tickets" }, await bugs.backlog());
  }
  return claimedSessions.length + claimedBugs.length;
}

async function loop() {
  while (!stop.signal.aborted) {
    let claimed = 0;
    try {
      claimed = await tick();
    } catch (err) {
      log.error({ err }, "worker tick failed");
    }
    lastLoop = Date.now();
    metrics.workerLastLoop.set(lastLoop / 1000);
    // Poll again straight away while there is work and spare capacity.
    if (claimed > 0 && inFlight.size < config.WORKER_CONCURRENCY) continue;
    // Sleep until the poll interval passes, a job finishes, or shutdown starts.
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        stop.signal.removeEventListener("abort", done);
        wake = () => {};
        resolve();
      };
      const timer = setTimeout(done, config.POLL_INTERVAL_MS);
      stop.signal.addEventListener("abort", done);
      wake = done;
    });
  }
}

loopDone = loop();
await loopDone;
