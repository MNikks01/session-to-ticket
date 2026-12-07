import { z } from "zod";

export const IdParams = z.object({ id: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type PageQuery = z.infer<typeof PageQuery>;

/** Postgres unique_violation, for creates that map a duplicate name to 409. */
export const isUniqueViolation = (err: unknown) => typeof err === "object" && err !== null && "code" in err && err.code === "23505";
