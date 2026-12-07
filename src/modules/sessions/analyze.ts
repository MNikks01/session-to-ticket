import { createHash } from "node:crypto";
import {
  arr,
  EventType,
  indexNodes,
  MouseInteraction,
  normalizeMessage,
  num,
  pageTemplate,
  rec,
  Source,
  str,
  type NodeInfo,
  type RrwebEvent,
} from "./rrweb.js";

export type SignalKind = "rage_click" | "dead_click" | "js_error" | "network_error";

export interface Step {
  /** Milliseconds since the session started. */
  at: number;
  kind: "navigate" | "click" | "input" | "error" | "network";
  text: string;
}

export interface Signal {
  kind: SignalKind;
  page: string;
  /** What the bug is about: the element clicked, the normalized error message or the failing request. */
  subject: string;
  at: number;
  /** Repeats within the session (clicks in a burst, the same error again). */
  count: number;
  fingerprint: string;
  /** The steps leading up to the signal, for reproduction. */
  steps: Step[];
}

export interface Analysis {
  durationMs: number;
  pages: string[];
  timeline: Step[];
  signals: Signal[];
}

export const RAGE_CLICKS = 3;
export const RAGE_WINDOW_MS = 1_000;
export const RAGE_RADIUS_PX = 30;
/** A click with no DOM change, navigation, input or request within this window did nothing visible. */
export const DEAD_CLICK_MS = 1_500;
const STEPS_BEFORE = 8;

export const fingerprint = (kind: SignalKind, page: string, subject: string) =>
  createHash("sha256").update(`${kind}\n${page}\n${subject}`).digest("hex");

interface Click {
  at: number;
  id: number | undefined;
  x: number;
  y: number;
  page: string;
  node: NodeInfo | undefined;
}

/**
 * Reads one session's rrweb events (any order) into a readable timeline and the bug signals in it: rage clicks
 * (3+ clicks on one element or spot within a second), dead clicks (nothing happened within 1.5 s), JavaScript errors
 * (console errors, an `error` custom event) and failed requests (5xx or network errors from a `network` custom event or
 * rrweb's network plugin). Pure: no I/O, so it is unit-tested on fixtures.
 */
export function analyze(events: RrwebEvent[]): Analysis {
  const sorted = [...events].sort((a, b) => a.timestamp - b.timestamp);
  const start = sorted[0]?.timestamp ?? 0;
  const nodes = new Map<number, NodeInfo>();
  const timeline: Step[] = [];
  const clicks: Click[] = [];
  /** Moments something visible happened: DOM changes, navigations, inputs, requests. */
  const activity: number[] = [];
  const raw: Omit<Signal, "fingerprint" | "steps" | "count">[] = [];
  let page = "/";
  const pages = new Set<string>();

  for (const e of sorted) {
    const at = e.timestamp - start;
    const data = rec(e.data) ?? {};
    if (e.type === EventType.Meta) {
      const href = str(data.href);
      if (href) {
        page = pageTemplate(href);
        pages.add(page);
        activity.push(at);
        timeline.push({ at, kind: "navigate", text: `Opened ${page}` });
      }
    } else if (e.type === EventType.FullSnapshot) {
      indexNodes(data.node, nodes);
    } else if (e.type === EventType.IncrementalSnapshot) {
      const source = num(data.source);
      if (source === Source.Mutation) {
        for (const add of arr(data.adds)) indexNodes(rec(add)?.node, nodes);
        if (arr(data.adds).length || arr(data.removes).length || arr(data.texts).length || arr(data.attributes).length) activity.push(at);
      } else if (source === Source.MouseInteraction && num(data.type) === MouseInteraction.Click) {
        const id = num(data.id);
        const node = id === undefined ? undefined : nodes.get(id);
        clicks.push({ at, id, x: num(data.x) ?? 0, y: num(data.y) ?? 0, page, node });
        timeline.push({ at, kind: "click", text: `Clicked ${node?.label ?? "an element"}` });
      } else if (source === Source.Input) {
        const id = num(data.id);
        activity.push(at);
        // The typed value is never read: it is personal data and not needed to reproduce.
        const last = timeline.at(-1);
        const label = `Typed into ${(id !== undefined && nodes.get(id)?.label) || "a field"}`;
        if (last?.kind !== "input" || last.text !== label) timeline.push({ at, kind: "input", text: label });
      }
    } else if (e.type === EventType.Custom) {
      const tag = str(data.tag);
      const payload = rec(data.payload) ?? {};
      if (tag === "error") error(at, str(payload.message));
      if (tag === "network") request(at, str(payload.method), str(payload.url), num(payload.status));
    } else if (e.type === EventType.Plugin) {
      const plugin = str(data.plugin) ?? "";
      const payload = rec(data.payload) ?? {};
      if (plugin.startsWith("rrweb/console") && str(payload.level) === "error")
        error(
          at,
          arr(payload.payload)
            .map((p) => (typeof p === "string" ? p : ""))
            .join(" "),
        );
      if (plugin.startsWith("rrweb/network"))
        for (const r of arr(payload.requests)) {
          const req = rec(r) ?? {};
          request(at, str(req.method), str(req.name) ?? str(req.url), num(req.responseStatus) ?? num(req.status));
        }
    }
  }

  function error(at: number, message: string | undefined) {
    const subject = normalizeMessage(message?.replace(/^["']|["']$/g, "") || "Unknown error");
    raw.push({ kind: "js_error", page, subject, at });
    timeline.push({ at, kind: "error", text: `Error: ${subject}` });
  }

  function request(at: number, method: string | undefined, url: string | undefined, status: number | undefined) {
    activity.push(at);
    if (!url) return;
    // status 0 is how browsers report a request that never got a response (network error, CORS, abort).
    if (status !== undefined && status !== 0 && status < 500) return;
    const subject = `${(method ?? "GET").toUpperCase()} ${pageTemplate(url)} → ${status ? status : "network error"}`;
    raw.push({ kind: "network_error", page, subject, at });
    timeline.push({ at, kind: "network", text: `Request failed: ${subject}` });
  }

  // Rage clicks: bursts of clicks on one element (or one spot), each burst reported once.
  for (let i = 0; i < clicks.length;) {
    const first = clicks[i]!;
    let j = i + 1;
    const same = (c: Click) =>
      first.id !== undefined && c.id === first.id ? true : Math.hypot(c.x - first.x, c.y - first.y) <= RAGE_RADIUS_PX;
    while (j < clicks.length && clicks[j]!.at - clicks[j - 1]!.at <= RAGE_WINDOW_MS && same(clicks[j]!)) j++;
    if (j - i >= RAGE_CLICKS)
      raw.push({
        kind: "rage_click",
        page: first.page,
        subject: first.node?.label ?? `spot ${Math.round(first.x)},${Math.round(first.y)}`,
        at: first.at,
      });
    i = j;
  }

  // Dead clicks: a click on a non-field element followed by no visible activity; a rage burst already covers repeats.
  const near = (a: Click, b: Click | undefined) =>
    b !== undefined && Math.abs(a.at - b.at) <= RAGE_WINDOW_MS && (a.id === b.id || Math.hypot(a.x - b.x, a.y - b.y) <= RAGE_RADIUS_PX);
  const lastEvent = (sorted.at(-1)?.timestamp ?? start) - start;
  for (const [i, c] of clicks.entries()) {
    if (c.node?.field || near(c, clicks[i - 1]) || near(c, clicks[i + 1])) continue;
    const reacted = activity.some((t) => t >= c.at && t - c.at <= DEAD_CLICK_MS);
    // Only judge clicks with the full window recorded after them.
    if (!reacted && lastEvent - c.at >= DEAD_CLICK_MS)
      raw.push({ kind: "dead_click", page: c.page, subject: c.node?.label ?? "an element", at: c.at });
  }

  // One signal per fingerprint per session: the first occurrence, counted.
  const byPrint = new Map<string, Signal>();
  for (const s of raw.sort((a, b) => a.at - b.at)) {
    const fp = fingerprint(s.kind, s.page, s.subject);
    const seen = byPrint.get(fp);
    if (seen) seen.count++;
    else
      byPrint.set(fp, {
        ...s,
        count: 1,
        fingerprint: fp,
        steps: timeline.filter((t) => t.at <= s.at).slice(-STEPS_BEFORE - 1),
      });
  }

  return {
    durationMs: (sorted.at(-1)?.timestamp ?? start) - start,
    pages: [...pages],
    timeline,
    signals: [...byPrint.values()],
  };
}
