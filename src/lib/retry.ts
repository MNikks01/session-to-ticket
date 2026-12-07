/** Exponential backoff with full jitter for a job's next attempt: 2 s, 4 s, 8 s ... capped at 60 s. */
export function backoffMs(attempt: number, random = Math.random): number {
  return Math.round(random() * Math.min(60_000, 2_000 * 2 ** (attempt - 1)));
}
