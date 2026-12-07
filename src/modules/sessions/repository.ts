import { createHash } from "node:crypto";
import type pg from "pg";
import { transaction } from "../../lib/tx.js";
import { RrwebEvent } from "./rrweb.js";
import type { Signal } from "./analyze.js";
import type { IngestChunk } from "./schemas.js";

export type IngestResult = "stored" | "duplicate" | "closed" | "too_many_chunks";

export interface ClaimedSession {
  id: number;
  projectId: number;
  attempts: number;
  minSessions: number;
}

export class SessionRepository {
  constructor(
    private readonly pool: pg.Pool,
    private readonly opts: { userHashSalt: string; maxChunks: number },
  ) {}

  /**
   * Stores one chunk. The session row is upserted first, which locks it, so a chunk never races the worker claiming the
   * session: once a session is being analyzed, later chunks are refused rather than silently dropped after analysis.
   */
  async ingest(projectId: number, c: IngestChunk): Promise<IngestResult> {
    const userHash = c.userId === undefined ? null : createHash("sha256").update(`${this.opts.userHashSalt}:${c.userId}`).digest("hex");
    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<{ id: string; status: string; chunks: number }>(
        `INSERT INTO sessions (project_id, external_id, user_hash) VALUES ($1, $2, $3)
         ON CONFLICT (project_id, external_id) DO UPDATE SET user_hash = COALESCE(sessions.user_hash, EXCLUDED.user_hash)
         RETURNING id, status, chunks`,
        [projectId, c.sessionId, userHash],
      );
      const s = rows[0]!;
      if (s.status !== "open") return "closed";
      if (s.chunks >= this.opts.maxChunks) return "too_many_chunks";
      const inserted = await client.query(
        "INSERT INTO session_chunks (session_id, seq, events) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        [s.id, c.seq, JSON.stringify(c.events)],
      );
      if (inserted.rowCount === 0) {
        if (c.end) await client.query("UPDATE sessions SET ended_at = COALESCE(ended_at, now()) WHERE id = $1", [s.id]);
        return "duplicate";
      }
      await client.query(
        `UPDATE sessions SET chunks = chunks + 1, events = events + $2, last_event_at = now(),
           ended_at = CASE WHEN $3 THEN COALESCE(ended_at, now()) ELSE ended_at END
         WHERE id = $1`,
        [s.id, c.events.length, c.end],
      );
      return "stored";
    });
  }

  /** Claims sessions that ended or went idle, plus analyses whose lease expired (a crashed worker or a retry backoff). */
  async claim(limit: number, idleMs: number, leaseMs: number): Promise<ClaimedSession[]> {
    const { rows } = await this.pool.query<{ id: string; project_id: string; attempts: number; min_sessions: number }>(
      `WITH due AS (
         SELECT id FROM sessions
         WHERE (status = 'open' AND (ended_at IS NOT NULL OR last_event_at < now() - make_interval(secs => $2::float8 / 1000)))
            OR (status = 'analyzing' AND locked_until < now())
         ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE sessions s SET status = 'analyzing', attempts = s.attempts + 1, locked_until = now() + make_interval(secs => $3::float8 / 1000)
       FROM due, projects p
       WHERE s.id = due.id AND p.id = s.project_id
       RETURNING s.id, s.project_id, s.attempts, p.min_sessions`,
      [limit, idleMs, leaseMs],
    );
    return rows.map((r) => ({ id: Number(r.id), projectId: Number(r.project_id), attempts: r.attempts, minSessions: r.min_sessions }));
  }

  async events(sessionId: number): Promise<RrwebEvent[]> {
    const { rows } = await this.pool.query<{ events: unknown }>("SELECT events FROM session_chunks WHERE session_id = $1 ORDER BY seq", [
      sessionId,
    ]);
    return rows.flatMap((r) => RrwebEvent.array().parse(r.events));
  }

  /**
   * Records the session's signals as bugs in one transaction: each signal adds this session to its bug (created on first
   * sight), the bug is queued for a ticket once enough sessions hit it, and the raw recording is deleted. The attempts
   * check makes a worker whose lease was taken over commit nothing.
   */
  async complete(s: ClaimedSession, signals: Signal[]): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      const owned = await client.query(
        "UPDATE sessions SET status = 'done', locked_until = NULL, signals = $3, error = NULL, analyzed_at = now() WHERE id = $1 AND status = 'analyzing' AND attempts = $2",
        [s.id, s.attempts, signals.length],
      );
      if (owned.rowCount === 0) return false;
      for (const sig of signals) {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO bugs (project_id, fingerprint, kind, page, subject, sessions, occurrences, ticket_status)
           VALUES ($1, $2, $3, $4, $5, 1, $6, CASE WHEN $7 <= 1 THEN 'pending' ELSE 'waiting' END)
           ON CONFLICT (project_id, fingerprint) DO UPDATE SET
             sessions = bugs.sessions + 1, occurrences = bugs.occurrences + EXCLUDED.occurrences, last_seen = now(),
             ticket_status = CASE WHEN bugs.ticket_status = 'waiting' AND bugs.sessions + 1 >= $7 THEN 'pending' ELSE bugs.ticket_status END,
             run_after = CASE WHEN bugs.ticket_status = 'waiting' THEN now() ELSE bugs.run_after END
           RETURNING id`,
          [s.projectId, sig.fingerprint, sig.kind, sig.page, sig.subject, sig.count, s.minSessions],
        );
        await client.query("INSERT INTO bug_sessions (bug_id, session_id, evidence) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [
          rows[0]!.id,
          s.id,
          JSON.stringify(sig.steps),
        ]);
      }
      await client.query("DELETE FROM session_chunks WHERE session_id = $1", [s.id]);
      return true;
    });
  }

  /** A failed analysis keeps its lease until the backoff passes, then the claim's expired-lease branch picks it up. */
  async retry(s: ClaimedSession, delayMs: number, error: string) {
    await this.pool.query(
      "UPDATE sessions SET locked_until = now() + make_interval(secs => $3::float8 / 1000), error = $4 WHERE id = $1 AND status = 'analyzing' AND attempts = $2",
      [s.id, s.attempts, delayMs, error],
    );
  }

  async fail(s: ClaimedSession, error: string) {
    await transaction(this.pool, async (client) => {
      await client.query(
        "UPDATE sessions SET status = 'failed', locked_until = NULL, error = $3 WHERE id = $1 AND status = 'analyzing' AND attempts = $2",
        [s.id, s.attempts, error],
      );
      await client.query("DELETE FROM session_chunks WHERE session_id = $1", [s.id]);
    });
  }

  async backlog(idleMs: number): Promise<number> {
    const { rows } = await this.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM sessions
       WHERE status = 'analyzing' OR (status = 'open' AND (ended_at IS NOT NULL OR last_event_at < now() - make_interval(secs => $1::float8 / 1000)))`,
      [idleMs],
    );
    return rows[0]!.n;
  }
}
