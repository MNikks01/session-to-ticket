import { Router, type RequestHandler } from "express";
import { IdParams, isUniqueViolation, PageQuery } from "../../lib/params.js";
import type { ProjectRepository } from "./repository.js";
import { NewProject } from "./schemas.js";

export interface ProjectRouteDeps {
  repo: ProjectRepository;
  authenticate: RequestHandler;
  idempotency: RequestHandler;
  /** Trackers this deployment has credentials for. */
  trackers: { linear: boolean; jira: boolean };
}

/** Projects: one per recorded app, with the tracker its tickets go to. */
export function projectRoutes(deps: ProjectRouteDeps): Router {
  const router = Router();

  router.post("/v1/projects", deps.authenticate, deps.idempotency, async (req, res) => {
    const body = NewProject.parse(req.body);
    if (body.tracker.type !== "none" && !deps.trackers[body.tracker.type])
      return void res.status(400).json({ error: `This deployment has no ${body.tracker.type} credentials configured` });
    try {
      res.status(201).json(await deps.repo.create(res.locals.apiKeyId!, body));
    } catch (err) {
      if (isUniqueViolation(err)) return void res.status(409).json({ error: "A project with this name already exists" });
      throw err;
    }
  });

  router.get("/v1/projects", deps.authenticate, async (req, res) => {
    const page = PageQuery.parse(req.query);
    res.json({ ...page, projects: await deps.repo.list(res.locals.apiKeyId!, page) });
  });

  router.get("/v1/projects/:id", deps.authenticate, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const project = params.success ? await deps.repo.get(res.locals.apiKeyId!, params.data.id) : undefined;
    if (!project) return void res.status(404).json({ error: "Not found" });
    res.json(project);
  });

  return router;
}
