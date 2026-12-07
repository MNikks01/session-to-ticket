import { describe, expect, it, vi } from "vitest";
import { createMetrics } from "../../src/lib/metrics.js";
import type { BugRepository, ClaimedBug } from "../../src/modules/bugs/repository.js";
import { processBug, type TicketWorkerDeps } from "../../src/modules/bugs/worker.js";
import { LlmError, type Llm } from "../../src/modules/llm/claude.js";
import { TrackerError, type Tracker } from "../../src/modules/trackers/tracker.js";

const claimed = (o: Partial<ClaimedBug> = {}): ClaimedBug => ({
  id: 7,
  attempts: 1,
  tracker: "linear",
  target: "TEAM",
  draft: null,
  facts: { kind: "dead_click", page: "/", subject: 'link "Help"', sessions: 2, occurrences: 2, evidence: [] },
  ...o,
});

function deps(o: { llm?: Llm; tracker?: Tracker } = {}) {
  const repo = { saveDraft: vi.fn(), filed: vi.fn(), drafted: vi.fn(), retry: vi.fn(), fail: vi.fn() };
  const d: TicketWorkerDeps = {
    repo: repo as unknown as BugRepository, // test double: only the methods processBug calls
    llm: o.llm ?? { enabled: false, draft: () => Promise.reject(new Error("off")) },
    trackers: { linear: o.tracker },
    metrics: createMetrics(),
    log: { warn: () => {}, error: () => {} },
    maxAttempts: 3,
    random: () => 1,
  };
  return { d, repo };
}

describe("processBug", () => {
  it("drafts with the template and stops when the project's tracker is not configured", async () => {
    const { d, repo } = deps();
    await processBug(claimed(), d);
    expect(repo.saveDraft.mock.calls[0]![1]).toMatchObject({ title: 'Clicking link "Help" on / does nothing' });
    expect(repo.drafted).toHaveBeenCalledOnce();
  });

  it("uses Claude's draft, files it with a stable key, and records the ticket", async () => {
    const draft = {
      title: "Help link is dead",
      summary: "s",
      stepsToReproduce: ["Open /"],
      expected: "e",
      actual: "a",
      severity: "low" as const,
    };
    const file = vi.fn<Tracker["file"]>().mockResolvedValue({ id: "TEAM-1", url: "https://l.test/TEAM-1" });
    const { d, repo } = deps({ llm: { enabled: true, draft: () => Promise.resolve(draft) }, tracker: { file } });
    await processBug(claimed(), d);
    expect(file.mock.calls[0]![0]).toMatchObject({ idempotencyKey: "session-bug-7", target: "TEAM", title: "Help link is dead" });
    expect(repo.filed).toHaveBeenCalledWith(expect.anything(), { id: "TEAM-1", url: "https://l.test/TEAM-1" });
  });

  it("falls back to the template when the model fails, and reuses a saved draft on retry", async () => {
    const file = vi.fn<Tracker["file"]>().mockResolvedValue({ id: "T-1", url: "https://l.test/T-1" });
    const llmDraft = vi.fn<Llm["draft"]>().mockRejectedValue(new LlmError("model returned 500", true));
    const { d, repo } = deps({ llm: { enabled: true, draft: llmDraft }, tracker: { file } });
    await processBug(claimed(), d);
    expect(repo.saveDraft.mock.calls[0]![1]).toMatchObject({ severity: "low" });
    const saved = { title: "Saved", summary: "", stepsToReproduce: ["x"], expected: "", actual: "", severity: "high" as const };
    llmDraft.mockClear();
    await processBug(claimed({ draft: saved, attempts: 2 }), d);
    expect(llmDraft).not.toHaveBeenCalled();
    expect(file.mock.calls[1]![0].title).toBe("Saved");
  });

  it("retries a retryable tracker error with backoff, and fails on a permanent one or after the last attempt", async () => {
    const file = vi.fn<Tracker["file"]>().mockRejectedValue(new TrackerError("Linear returned 503", true));
    const { d, repo } = deps({ tracker: { file } });
    await processBug(claimed(), d);
    expect(repo.retry).toHaveBeenCalledWith(expect.anything(), 2_000, "Linear returned 503");
    await processBug(claimed({ attempts: 3 }), d);
    expect(repo.fail).toHaveBeenLastCalledWith(expect.anything(), "Linear returned 503");
    file.mockRejectedValue(new TrackerError("Linear returned 401", false));
    await processBug(claimed(), d);
    expect(repo.fail).toHaveBeenLastCalledWith(expect.anything(), "Linear returned 401");
    await processBug(claimed({ attempts: 4 }), d);
    expect(repo.fail).toHaveBeenLastCalledWith(expect.anything(), "gave up after 3 attempts");
    expect(file).toHaveBeenCalledTimes(3);
  });
});
