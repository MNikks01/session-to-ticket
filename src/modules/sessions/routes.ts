import { Router, json, type RequestHandler } from "express";
import type { Metrics } from "../../lib/metrics.js";
import type { SessionRepository } from "./repository.js";
import { ingestChunk } from "./schemas.js";

export interface IngestRouteDeps {
  repo: SessionRepository;
  /** Resolves the public ingest key (Bearer pk_...) to its project. */
  authenticate: RequestHandler;
  limit: RequestHandler;
  maxEvents: number;
  maxChunks: number;
  metrics: Metrics;
}

/** The browser endpoint: rrweb chunks in, nothing out. Write-only, so a leaked ingest key exposes no data. */
export function ingestRoutes(d: IngestRouteDeps): Router {
  const router = Router();
  const Chunk = ingestChunk({ maxEvents: d.maxEvents, maxChunks: d.maxChunks });
  router.post("/v1/ingest", d.authenticate, d.limit, json({ limit: "5mb" }), async (req, res) => {
    const result = await d.repo.ingest(res.locals.projectId!, Chunk.parse(req.body));
    d.metrics.ingested.inc({ result });
    if (result === "closed") return void res.status(409).json({ error: "Session already analyzed; start a new session id" });
    if (result === "too_many_chunks") return void res.status(413).json({ error: "Session has too many chunks" });
    res.status(202).json({ status: result });
  });
  return router;
}
