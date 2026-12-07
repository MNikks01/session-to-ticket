import express from "express";
import type pg from "pg";
import type { Config } from "./config.js";
import { bearerAuth, createBaseApp, finish, perMinute } from "./lib/http.js";
import { idempotency } from "./lib/idempotency.js";
import { createMetrics, type Metrics } from "./lib/metrics.js";
import { ApiKeyRepository } from "./modules/auth/repository.js";
import { BugRepository } from "./modules/bugs/repository.js";
import { bugRoutes } from "./modules/bugs/routes.js";
import { healthRoutes } from "./modules/health/routes.js";
import { ProjectRepository } from "./modules/projects/repository.js";
import { projectRoutes } from "./modules/projects/routes.js";
import { SessionRepository } from "./modules/sessions/repository.js";
import { ingestRoutes } from "./modules/sessions/routes.js";

export interface AppDeps {
  config: Pick<
    Config,
    | "LOG_LEVEL"
    | "RATE_LIMIT_PER_MINUTE"
    | "INGEST_RATE_LIMIT_PER_MINUTE"
    | "TRUST_PROXY"
    | "CORS_ORIGINS"
    | "USER_HASH_SALT"
    | "MAX_EVENTS_PER_CHUNK"
    | "MAX_CHUNKS_PER_SESSION"
  >;
  pool: pg.Pool;
  /** Trackers this deployment has credentials for. */
  trackers: { linear: boolean; jira: boolean };
  metrics?: Metrics;
  /** True once shutdown has begun, so readiness fails while in-flight requests drain. */
  isShuttingDown?: () => boolean;
}

/** Composition root: wires modules together. HTTP lives in routes, logic in services and workers, SQL in repositories. */
export function buildApp({ config, pool, trackers, metrics = createMetrics(), isShuttingDown = () => false }: AppDeps) {
  const app = createBaseApp({
    logLevel: config.LOG_LEVEL,
    trustProxy: config.TRUST_PROXY,
    corsOrigins: config.CORS_ORIGINS,
    httpDuration: metrics.httpDuration,
  });
  const keys = new ApiKeyRepository(pool);
  const projects = new ProjectRepository(pool);
  const authenticate = bearerAuth((k) => keys.findActiveId(k));

  app.use(healthRoutes({ metrics, isShuttingDown, ping: () => pool.query("SELECT 1") }));
  // Browsers send chunks every few seconds, so ingest has its own, higher limit per ingest key (after a per-IP one) and its own body limit.
  app.use("/v1/ingest", perMinute(config.INGEST_RATE_LIMIT_PER_MINUTE));
  app.use(
    ingestRoutes({
      repo: new SessionRepository(pool, { userHashSalt: config.USER_HASH_SALT, maxChunks: config.MAX_CHUNKS_PER_SESSION }),
      authenticate: bearerAuth((k) => projects.findByIngestKey(k), "projectId"),
      limit: perMinute(config.INGEST_RATE_LIMIT_PER_MINUTE, (_req, res) => `project:${res.locals.projectId}`),
      maxEvents: config.MAX_EVENTS_PER_CHUNK,
      maxChunks: config.MAX_CHUNKS_PER_SESSION,
      metrics,
    }),
  );
  app.use(perMinute(config.RATE_LIMIT_PER_MINUTE));
  app.use(express.json({ limit: "64kb" }));
  // The ingest key is shown once: an idempotent replay of a project create must not store or return it.
  app.use(projectRoutes({ repo: projects, authenticate, idempotency: idempotency(pool, { omit: ["ingestKey"] }), trackers }));
  app.use(bugRoutes({ repo: new BugRepository(pool), authenticate }));
  return finish(app);
}
