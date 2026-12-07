import { Router, type RequestHandler } from "express";
import { IdParams, PageQuery } from "../../lib/params.js";
import type { BugRepository } from "./repository.js";

/** Bugs found in a project's sessions, with their ticket and the steps that led to them. */
export function bugRoutes(deps: { repo: BugRepository; authenticate: RequestHandler }): Router {
  const router = Router();

  router.get("/v1/projects/:id/bugs", deps.authenticate, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const page = PageQuery.parse(req.query);
    const bugs = params.success ? await deps.repo.list(res.locals.apiKeyId!, params.data.id, page) : undefined;
    if (!bugs) return void res.status(404).json({ error: "Not found" });
    res.json({ ...page, bugs });
  });

  router.get("/v1/bugs/:id", deps.authenticate, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const bug = params.success ? await deps.repo.get(res.locals.apiKeyId!, params.data.id) : undefined;
    if (!bug) return void res.status(404).json({ error: "Not found" });
    res.json(bug);
  });

  return router;
}
