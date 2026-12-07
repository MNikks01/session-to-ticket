import { createHash } from "node:crypto";
import type { RequestHandler } from "express";
import type pg from "pg";

interface StoredRow {
  request_hash: string;
  status_code: number | null;
  response: unknown;
}

const KEY = /^[\w-]{8,128}$/;

/**
 * Idempotency-Key support for create endpoints (mount after auth). The first request with a key runs and its
 * response is stored for 24 h; a retry with the same key and body replays it, a different body is 422, and a
 * retry while the first is still running is 409. A 5xx response is not stored, so the client can retry.
 * Top-level fields named in `omit` (secrets shown once) are never stored, so a replay returns the response without them.
 */
export function idempotency(pool: pg.Pool, opts: { omit?: readonly string[] } = {}): RequestHandler {
  const omit = opts.omit ?? [];
  return async (req, res, next) => {
    const key = req.header("idempotency-key");
    if (key === undefined) return next();
    if (!KEY.test(key)) return void res.status(400).json({ error: "Idempotency-Key must be 8-128 letters, digits, _ or -" });
    const scope = res.locals.apiKeyId!;
    const hash = createHash("sha256")
      .update(`${req.method} ${req.path} ${JSON.stringify(req.body)}`)
      .digest("hex");

    await pool.query("DELETE FROM idempotency_keys WHERE api_key_id = $1 AND key = $2 AND created_at < now() - interval '24 hours'", [
      scope,
      key,
    ]);
    const claimed = await pool.query(
      "INSERT INTO idempotency_keys (api_key_id, key, request_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [scope, key, hash],
    );

    if (claimed.rowCount === 0) {
      const { rows } = await pool.query<StoredRow>(
        "SELECT request_hash, status_code, response FROM idempotency_keys WHERE api_key_id = $1 AND key = $2",
        [scope, key],
      );
      const stored = rows[0];
      if (!stored) return next(); // expired between statements; treat as new
      if (stored.request_hash !== hash) return void res.status(422).json({ error: "Idempotency-Key was used with a different request" });
      if (stored.status_code === null) return void res.status(409).json({ error: "A request with this Idempotency-Key is in progress" });
      return void res.status(stored.status_code).set("idempotent-replayed", "true").json(stored.response);
    }

    let body: unknown;
    const json = res.json.bind(res);
    res.json = (payload: unknown) => {
      body = payload;
      return json(payload);
    };
    res.on("finish", () => {
      const done =
        res.statusCode >= 500
          ? pool.query("DELETE FROM idempotency_keys WHERE api_key_id = $1 AND key = $2", [scope, key])
          : pool.query("UPDATE idempotency_keys SET status_code = $3, response = $4 WHERE api_key_id = $1 AND key = $2", [
              scope,
              key,
              res.statusCode,
              JSON.stringify(withoutFields(body ?? null, omit)),
            ]);
      done.catch((err: unknown) => req.log.error({ err }, "failed to record idempotent response"));
    });
    next();
  };
}

function withoutFields(body: unknown, omit: readonly string[]): unknown {
  if (omit.length === 0 || typeof body !== "object" || body === null || Array.isArray(body)) return body;
  return Object.fromEntries(Object.entries(body).filter(([k]) => !omit.includes(k)));
}
