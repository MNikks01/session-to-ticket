import { z } from "zod";
import { RrwebEvent } from "./rrweb.js";

/** One batch of rrweb events from the browser. A retry of the same (sessionId, seq) is stored once. */
export const ingestChunk = (limits: { maxEvents: number; maxChunks: number }) =>
  z.object({
    sessionId: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/, "must be 8-100 letters, digits, - or _"),
    seq: z
      .number()
      .int()
      .min(0)
      .max(limits.maxChunks - 1),
    events: z.array(RrwebEvent).min(1).max(limits.maxEvents),
    /** The app's own user id, if any. Only a salted hash is stored. */
    userId: z.string().min(1).max(200).optional(),
    /** Set on the last chunk (page hidden or unloaded) so the session is analyzed without waiting for it to go idle. */
    end: z.boolean().default(false),
  });
export type IngestChunk = z.infer<ReturnType<typeof ingestChunk>>;
