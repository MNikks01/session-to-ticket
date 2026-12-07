import type pg from "pg";
import type { PageQuery } from "../../lib/params.js";
import type { SignalKind, Step } from "../sessions/analyze.js";
import { Draft, type BugFacts } from "./draft.js";

export type TicketStatus = "waiting" | "pending" | "filing" | "filed" | "drafted" | "failed";

interface BugRow {
  id: string;
  project_id: string;
  kind: SignalKind;
  page: string;
  subject: string;
  sessions: number;
  occurrences: number;
  first_seen: Date;
  last_seen: Date;
  ticket_status: TicketStatus;
  draft: unknown;
  external_id: string | null;
  external_url: string | null;
  error: string | null;
}

const COLUMNS =
  "b.id, b.project_id, b.kind, b.page, b.subject, b.sessions, b.occurrences, b.first_seen, b.last_seen, b.ticket_status, b.draft, b.external_id, b.external_url, b.error";

const toBug = (r: BugRow) => ({
  id: Number(r.id),
  projectId: Number(r.project_id),
  kind: r.kind,
  page: r.page,
  subject: r.subject,
  sessions: r.sessions,
  occurrences: r.occurrences,
  firstSeen: r.first_seen.toISOString(),
  lastSeen: r.last_seen.toISOString(),
  ticket: {
    status: r.ticket_status,
    draft: r.draft === null ? null : Draft.parse(r.draft),
    externalId: r.external_id,
    url: r.external_url,
    error: r.error,
  },
});
export type Bug = ReturnType<typeof toBug>;

export interface ClaimedBug {
  id: number;
  attempts: number;
  tracker: "none" | "linear" | "jira";
  target: string;
  /** A draft saved by an earlier attempt, reused so a retry files the same text. */
  draft: Draft | null;
  facts: BugFacts;
}

/** Sessions of evidence shown in a ticket and in the API. */
const EVIDENCE = 3;

export class BugRepository {
  constructor(private readonly pool: pg.Pool) {}

  async list(owner: number, projectId: number, page: PageQuery): Promise<Bug[] | undefined> {
    const { rows } = await this.pool.query<BugRow & { owned: boolean }>(
      `SELECT ${COLUMNS} FROM projects p LEFT JOIN LATERAL (
         SELECT * FROM bugs WHERE project_id = p.id ORDER BY last_seen DESC, id DESC LIMIT $3 OFFSET $4
       ) b ON true
       WHERE p.id = $1 AND p.api_key_id = $2`,
      [projectId, owner, page.limit, page.offset],
    );
    if (rows.length === 0) return undefined; // no such project for this key
    return rows.filter((r) => r.id !== null).map(toBug);
  }

  async get(owner: number, id: number): Promise<(Bug & { evidence: Step[][] }) | undefined> {
    const { rows } = await this.pool.query<BugRow>(
      `SELECT ${COLUMNS} FROM bugs b JOIN projects p ON p.id = b.project_id WHERE b.id = $1 AND p.api_key_id = $2`,
      [id, owner],
    );
    if (!rows[0]) return undefined;
    return { ...toBug(rows[0]), evidence: await this.evidence(id) };
  }

  private async evidence(bugId: number): Promise<Step[][]> {
    const { rows } = await this.pool.query<{ evidence: Step[] }>(
      "SELECT evidence FROM bug_sessions WHERE bug_id = $1 ORDER BY created_at DESC LIMIT $2",
      [bugId, EVIDENCE],
    );
    return rows.map((r) => r.evidence);
  }

  /** Claims bugs queued for a ticket, plus filings whose lease expired after a crash. */
  async claim(limit: number, leaseMs: number): Promise<ClaimedBug[]> {
    const { rows } = await this.pool.query<BugRow & { attempts: number; tracker: ClaimedBug["tracker"]; tracker_target: string }>(
      `WITH due AS (
         SELECT id FROM bugs
         WHERE (ticket_status = 'pending' AND run_after <= now()) OR (ticket_status = 'filing' AND locked_until < now())
         ORDER BY run_after, id LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE bugs b SET ticket_status = 'filing', attempts = b.attempts + 1, locked_until = now() + make_interval(secs => $2::float8 / 1000)
       FROM due, projects p
       WHERE b.id = due.id AND p.id = b.project_id
       RETURNING ${COLUMNS}, b.attempts, p.tracker, p.tracker_target`,
      [limit, leaseMs],
    );
    return Promise.all(
      rows.map(async (r) => ({
        id: Number(r.id),
        attempts: r.attempts,
        tracker: r.tracker,
        target: r.tracker_target,
        draft: r.draft === null ? null : Draft.parse(r.draft),
        facts: {
          kind: r.kind,
          page: r.page,
          subject: r.subject,
          sessions: r.sessions,
          occurrences: r.occurrences,
          evidence: await this.evidence(Number(r.id)),
        },
      })),
    );
  }

  private async settle(b: ClaimedBug, set: string, params: unknown[]) {
    await this.pool.query(`UPDATE bugs SET locked_until = NULL, ${set} WHERE id = $1 AND ticket_status = 'filing' AND attempts = $2`, [
      b.id,
      b.attempts,
      ...params,
    ]);
  }

  saveDraft = (b: ClaimedBug, draft: Draft) =>
    this.pool.query("UPDATE bugs SET draft = $3 WHERE id = $1 AND ticket_status = 'filing' AND attempts = $2", [
      b.id,
      b.attempts,
      JSON.stringify(draft),
    ]);
  filed = (b: ClaimedBug, ticket: { id: string; url: string }) =>
    this.settle(b, "ticket_status = 'filed', external_id = $3, external_url = $4, error = NULL", [ticket.id, ticket.url]);
  drafted = (b: ClaimedBug) => this.settle(b, "ticket_status = 'drafted', error = NULL", []);
  retry = (b: ClaimedBug, delayMs: number, error: string) =>
    this.settle(b, "ticket_status = 'pending', run_after = now() + make_interval(secs => $3::float8 / 1000), error = $4", [delayMs, error]);
  fail = (b: ClaimedBug, error: string) => this.settle(b, "ticket_status = 'failed', error = $3", [error]);

  async backlog(): Promise<number> {
    const { rows } = await this.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM bugs WHERE ticket_status IN ('pending', 'filing')",
    );
    return rows[0]!.n;
  }
}
