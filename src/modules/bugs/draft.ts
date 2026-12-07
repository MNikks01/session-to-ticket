import { z } from "zod";
import type { SignalKind, Step } from "../sessions/analyze.js";

export const Draft = z.object({
  title: z.string().min(1).max(200),
  summary: z.string().max(2_000),
  stepsToReproduce: z.array(z.string().max(500)).min(1).max(15),
  expected: z.string().max(1_000),
  actual: z.string().max(1_000),
  severity: z.enum(["low", "medium", "high"]),
});
export type Draft = z.infer<typeof Draft>;

export interface BugFacts {
  kind: SignalKind;
  page: string;
  subject: string;
  sessions: number;
  occurrences: number;
  /** Steps from up to three affected sessions, most recent first. */
  evidence: Step[][];
}

const WHAT: Record<SignalKind, (b: BugFacts) => Pick<Draft, "title" | "expected" | "actual">> = {
  rage_click: (b) => ({
    title: `Rage clicks on ${b.subject} on ${b.page}`,
    expected: `Clicking ${b.subject} responds on the first click.`,
    actual: `Users clicked ${b.subject} three or more times within a second, which usually means it looked unresponsive.`,
  }),
  dead_click: (b) => ({
    title: `Clicking ${b.subject} on ${b.page} does nothing`,
    expected: `Clicking ${b.subject} changes the page, navigates or sends a request.`,
    actual: `Nothing changed on the page and no request was sent within 1.5 s of the click.`,
  }),
  js_error: (b) => ({
    title: `JavaScript error on ${b.page}: ${b.subject}`,
    expected: "The page runs without errors.",
    actual: `The browser logged: ${b.subject}`,
  }),
  network_error: (b) => ({
    title: `Request fails on ${b.page}: ${b.subject}`,
    expected: "The request succeeds.",
    actual: `The request failed (${b.subject}).`,
  }),
};

/** The deterministic draft used without an Anthropic key, and as the fallback shape the model's draft must match. */
export function templateDraft(b: BugFacts): Draft {
  const steps = (b.evidence[0] ?? []).map((s) => s.text).slice(-10);
  return {
    ...WHAT[b.kind](b),
    title: WHAT[b.kind](b).title.slice(0, 200),
    summary: `Seen in ${b.sessions} session${b.sessions === 1 ? "" : "s"} (${b.occurrences} time${b.occurrences === 1 ? "" : "s"}), detected automatically from session recordings.`,
    stepsToReproduce: steps.length ? steps : [`Open ${b.page}`],
    severity: b.kind === "js_error" || b.kind === "network_error" || b.sessions >= 10 ? "high" : b.sessions >= 3 ? "medium" : "low",
  };
}

/** Escapes Markdown so text from the recorded page (labels, error messages) cannot add links, images or formatting. */
export const escapeMarkdown = (s: string) => s.replace(/[\\`*_{}[\]()<>#+!|~-]/g, (c) => `\\${c}`);

/** The ticket body for Linear (Markdown). Every user- or model-supplied string is escaped. */
export function toMarkdown(d: Draft, b: BugFacts): string {
  return [
    escapeMarkdown(d.summary),
    "",
    "**Steps to reproduce**",
    ...d.stepsToReproduce.map((s, i) => `${i + 1}. ${escapeMarkdown(s)}`),
    "",
    `**Expected:** ${escapeMarkdown(d.expected)}`,
    "",
    `**Actual:** ${escapeMarkdown(d.actual)}`,
    "",
    `Page: \`${b.page.replaceAll("`", "")}\` · signal: ${b.kind} · ${b.sessions} sessions · severity: ${d.severity}`,
  ].join("\n");
}

type AdfNode = { type: string; content?: AdfNode[]; text?: string; marks?: { type: string }[]; attrs?: Record<string, number> };
const p = (...content: AdfNode[]): AdfNode => ({ type: "paragraph", content });
const t = (text: string, strong = false): AdfNode =>
  strong ? { type: "text", text, marks: [{ type: "strong" }] } : { type: "text", text };

/** The ticket body for Jira Cloud (Atlassian Document Format: structured JSON, so no escaping is needed). */
export function toAdf(d: Draft, b: BugFacts): AdfNode {
  return {
    type: "doc",
    attrs: { version: 1 },
    content: [
      p(t(d.summary)),
      p(t("Steps to reproduce", true)),
      { type: "orderedList", content: d.stepsToReproduce.map((s) => ({ type: "listItem", content: [p(t(s))] })) },
      p(t("Expected: ", true), t(d.expected)),
      p(t("Actual: ", true), t(d.actual)),
      p(t(`Page: ${b.page} · signal: ${b.kind} · ${b.sessions} sessions · severity: ${d.severity}`)),
    ],
  };
}
