import type { Metrics } from "../../lib/metrics.js";
import { backoffMs } from "../../lib/retry.js";
import type { Llm } from "../llm/claude.js";
import { TrackerError, type Tracker } from "../trackers/tracker.js";
import { templateDraft, toAdf, toMarkdown, type Draft } from "./draft.js";
import type { BugRepository, ClaimedBug } from "./repository.js";

export interface TicketWorkerDeps {
  repo: BugRepository;
  llm: Llm;
  /** Trackers this deployment has credentials for; a project whose tracker is missing gets a draft only. */
  trackers: { linear?: Tracker; jira?: Tracker };
  metrics: Metrics;
  log: { warn(obj: object, msg: string): void; error(obj: object, msg: string): void };
  maxAttempts: number;
  random?: () => number;
}

/**
 * Writes the ticket for one bug (Claude, or the template without a key or when the model fails) and files it.
 * The draft is saved before filing so a retry sends the same text, and the tracker call is idempotent per bug,
 * so a crash between filing and recording it cannot open a second ticket.
 */
export async function processBug(b: ClaimedBug, d: TicketWorkerDeps): Promise<void> {
  if (b.attempts > d.maxAttempts) return d.repo.fail(b, `gave up after ${d.maxAttempts} attempts`);
  let draft: Draft | null = b.draft;
  if (!draft) {
    draft = templateDraft(b.facts);
    if (d.llm.enabled)
      try {
        draft = await d.metrics.track("anthropic", () => d.llm.draft(b.facts));
      } catch (err) {
        d.log.warn({ err, bugId: b.id }, "model draft failed; using the template");
      }
    await d.repo.saveDraft(b, draft);
  }

  const tracker = b.tracker === "none" ? undefined : d.trackers[b.tracker];
  if (!tracker) {
    await d.repo.drafted(b);
    d.metrics.tickets.inc({ outcome: "drafted" });
    return;
  }
  try {
    const ticket = await d.metrics.track(b.tracker, () =>
      tracker.file({
        idempotencyKey: `session-bug-${b.id}`,
        target: b.target,
        title: draft.title,
        markdown: toMarkdown(draft, b.facts),
        adf: toAdf(draft, b.facts),
      }),
    );
    await d.repo.filed(b, ticket);
    d.metrics.tickets.inc({ outcome: "filed" });
  } catch (err) {
    const message = err instanceof TrackerError ? err.message : "filing failed";
    if (!(err instanceof TrackerError)) d.log.error({ err, bugId: b.id }, "unexpected filing error");
    if (err instanceof TrackerError && err.retryable && b.attempts < d.maxAttempts) {
      await d.repo.retry(b, backoffMs(b.attempts, d.random), message);
      d.metrics.tickets.inc({ outcome: "retry" });
    } else {
      await d.repo.fail(b, message);
      d.metrics.tickets.inc({ outcome: "failed" });
    }
  }
}
