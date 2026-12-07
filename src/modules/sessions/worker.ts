import type { Metrics } from "../../lib/metrics.js";
import { backoffMs } from "../../lib/retry.js";
import { analyze } from "./analyze.js";
import type { ClaimedSession, SessionRepository } from "./repository.js";

export interface SessionWorkerDeps {
  repo: SessionRepository;
  metrics: Metrics;
  log: { error(obj: object, msg: string): void };
  maxAttempts: number;
  random?: () => number;
}

/** Analyzes one finished session into bug signals and records them. Only database errors can fail it, so it retries with backoff. */
export async function processSession(s: ClaimedSession, d: SessionWorkerDeps): Promise<void> {
  if (s.attempts > d.maxAttempts) return d.repo.fail(s, `gave up after ${d.maxAttempts} attempts`);
  try {
    const { signals } = analyze(await d.repo.events(s.id));
    if (!(await d.repo.complete(s, signals))) return; // the lease was taken over; the other worker records it
    d.metrics.sessionsAnalyzed.inc();
    for (const sig of signals) d.metrics.signals.inc({ kind: sig.kind });
  } catch (err) {
    d.log.error({ err, sessionId: s.id }, "session analysis failed");
    if (s.attempts >= d.maxAttempts) await d.repo.fail(s, "analysis failed");
    else await d.repo.retry(s, backoffMs(s.attempts, d.random), "analysis failed; retrying");
  }
}
