/** A failed tracker call. retryable: timeouts, connection errors, rate limits and 5xx. */
export class TrackerError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export interface NewTicket {
  /** Stable per bug, so filing again after a crash finds the first ticket instead of opening a second. */
  idempotencyKey: string;
  target: string;
  title: string;
  markdown: string;
  adf: unknown;
}

export interface Tracker {
  file(t: NewTicket): Promise<{ id: string; url: string }>;
}

/** POSTs or GETs JSON with a hard deadline and no redirects; maps failures to retryable or not. */
export async function requestJson(
  fetchImpl: typeof fetch,
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string },
  timeoutMs: number,
  name: string,
  /** GraphQL APIs report errors (including rate limits) as a 400 with an `errors` body: return it for the caller to read. */
  acceptBadRequest = false,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new TrackerError(`${name} timed out or could not connect`, true);
  }
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok && !(acceptBadRequest && res.status === 400 && json !== null))
    throw new TrackerError(`${name} returned ${res.status}`, res.status === 429 || res.status >= 500);
  return json;
}
