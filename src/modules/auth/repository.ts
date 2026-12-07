import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";

export const hashKey = (raw: string) => createHash("sha256").update(raw).digest("hex");
export const generateKey = () => `stk_${randomBytes(32).toString("base64url")}`;

/** API keys are stored only as SHA-256 hashes; the raw key is returned once at creation. */
export class ApiKeyRepository {
  constructor(readonly pool: pg.Pool) {}

  async create(name: string) {
    const raw = generateKey();
    await this.pool.query("INSERT INTO api_keys (name, key_hash) VALUES ($1, $2)", [name, hashKey(raw)]);
    return raw;
  }

  async findActiveId(rawKey: string) {
    const { rows } = await this.pool.query<{ id: string }>("SELECT id FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL", [
      hashKey(rawKey),
    ]);
    return rows[0] ? Number(rows[0].id) : undefined;
  }
}
