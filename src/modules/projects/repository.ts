import { randomBytes } from "node:crypto";
import type pg from "pg";
import type { PageQuery } from "../../lib/params.js";
import { hashKey } from "../auth/repository.js";
import type { NewProject } from "./schemas.js";

interface ProjectRow {
  id: string;
  name: string;
  tracker: "none" | "linear" | "jira";
  tracker_target: string;
  min_sessions: number;
  created_at: Date;
}

const toProject = (r: ProjectRow) => ({
  id: Number(r.id),
  name: r.name,
  tracker: r.tracker,
  trackerTarget: r.tracker_target,
  minSessions: r.min_sessions,
  createdAt: r.created_at.toISOString(),
});
export type Project = ReturnType<typeof toProject>;

const COLUMNS = "id, name, tracker, tracker_target, min_sessions, created_at";

export class ProjectRepository {
  constructor(private readonly pool: pg.Pool) {}

  /** The ingest key goes into the recorded site's browser code; it is returned once and stored hashed. */
  async create(owner: number, p: NewProject): Promise<Project & { ingestKey: string }> {
    const ingestKey = `pk_${randomBytes(24).toString("base64url")}`;
    const target = p.tracker.type === "linear" ? p.tracker.teamId : p.tracker.type === "jira" ? p.tracker.projectKey : "";
    const { rows } = await this.pool.query<ProjectRow>(
      `INSERT INTO projects (api_key_id, name, ingest_key_hash, tracker, tracker_target, min_sessions) VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${COLUMNS}`,
      [owner, p.name, hashKey(ingestKey), p.tracker.type, target, p.minSessions],
    );
    return { ...toProject(rows[0]!), ingestKey };
  }

  async get(owner: number, id: number): Promise<Project | undefined> {
    const { rows } = await this.pool.query<ProjectRow>(`SELECT ${COLUMNS} FROM projects WHERE id = $1 AND api_key_id = $2`, [id, owner]);
    return rows[0] && toProject(rows[0]);
  }

  async list(owner: number, page: PageQuery) {
    const { rows } = await this.pool.query<ProjectRow>(
      `SELECT ${COLUMNS} FROM projects WHERE api_key_id = $1 ORDER BY id DESC LIMIT $2 OFFSET $3`,
      [owner, page.limit, page.offset],
    );
    return rows.map(toProject);
  }

  async findByIngestKey(raw: string): Promise<number | undefined> {
    const { rows } = await this.pool.query<{ id: string }>("SELECT id FROM projects WHERE ingest_key_hash = $1", [hashKey(raw)]);
    return rows[0] ? Number(rows[0].id) : undefined;
  }
}
