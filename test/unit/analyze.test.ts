import { describe, expect, it } from "vitest";
import { analyze, DEAD_CLICK_MS, fingerprint } from "../../src/modules/sessions/analyze.js";
import { normalizeMessage, pageTemplate } from "../../src/modules/sessions/rrweb.js";
import { checkoutSession } from "../fixtures/session.js";

describe("analyze", () => {
  const result = analyze(checkoutSession());
  const byKind = (k: string) => result.signals.filter((s) => s.kind === k);

  it("finds one of each signal in the checkout fixture", () => {
    expect(result.signals.map((s) => s.kind).sort()).toEqual(["dead_click", "js_error", "network_error", "rage_click"]);
    expect(byKind("rage_click")[0]).toMatchObject({ page: "/checkout/:id", subject: 'button "Pay now"', count: 1 });
    expect(byKind("dead_click")[0]).toMatchObject({ subject: 'link "Help"' });
    expect(byKind("js_error")[0]!.subject).toBe("TypeError: Cannot read properties of undefined (reading <str>) at order <n>");
    expect(byKind("network_error")[0]!.subject).toBe("POST /orders/:id → 502");
  });

  it("keeps the steps that led to each signal, without typed values, queries or tokens", () => {
    const steps = byKind("js_error")[0]!.steps.map((s) => s.text);
    expect(steps).toEqual([
      "Opened /checkout/:id",
      'Typed into input "Card number"',
      'Clicked button "Pay now"',
      'Clicked button "Pay now"',
      'Clicked button "Pay now"',
      'Clicked button "Pay now"',
      "Error: TypeError: Cannot read properties of undefined (reading <str>) at order <n>",
    ]);
    const all = JSON.stringify(result);
    expect(all).not.toContain("4111");
    expect(all).not.toContain("secret-token");
  });

  it("does not report a click that changed the page, a click on a field, or one too close to the end to judge", () => {
    const events = checkoutSession().filter((e) => !(e.type === 3 && (e.data as { id?: number }).id === 12));
    const start = events[0]!.timestamp;
    events.push(
      { type: 3, timestamp: start + 6_000, data: { source: 2, type: 2, id: 10, x: 900, y: 900 } },
      { type: 3, timestamp: start + 6_300, data: { source: 0, adds: [], removes: [{ id: 5 }], texts: [], attributes: [] } },
      { type: 3, timestamp: start + 7_000, data: { source: 2, type: 2, id: 11, x: 300, y: 300 } },
      { type: 3, timestamp: start + 8_000 - DEAD_CLICK_MS + 100, data: { source: 2, type: 2, id: 10, x: 50, y: 700 } },
    );
    expect(analyze(events).signals.filter((s) => s.kind === "dead_click")).toEqual([]);
  });

  it("counts repeats within a session under one fingerprint and accepts events out of order", () => {
    const events = checkoutSession();
    const start = events[0]!.timestamp;
    events.push({
      type: 5,
      timestamp: start + 3_000,
      data: { tag: "error", payload: { message: "TypeError: Cannot read properties of undefined (reading 'total') at order 1" } },
    });
    const r = analyze(events.reverse());
    const err = r.signals.find((s) => s.kind === "js_error")!;
    expect(err.count).toBe(2);
    expect(err.fingerprint).toBe(fingerprint("js_error", "/checkout/:id", err.subject));
    expect(r.durationMs).toBe(8_000);
  });

  it("reads console errors and custom network events", () => {
    const r = analyze([
      { type: 4, timestamp: 0, data: { href: "https://a.test/" } },
      {
        type: 6,
        timestamp: 10,
        data: { plugin: "rrweb/console@1", payload: { level: "error", payload: ['"Uncaught ReferenceError: x is not defined"'] } },
      },
      { type: 6, timestamp: 20, data: { plugin: "rrweb/console@1", payload: { level: "warn", payload: ["ignored"] } } },
      { type: 5, timestamp: 30, data: { tag: "network", payload: { method: "get", url: "/api/items/42", status: 0 } } },
      { type: 5, timestamp: 40, data: { tag: "network", payload: { method: "get", url: "/api/items/42", status: 404 } } },
    ]);
    expect(r.signals.map((s) => s.subject)).toEqual(["Uncaught ReferenceError: x is not defined", "GET /api/items/:id → network error"]);
  });

  it("handles an empty or junk session", () => {
    expect(analyze([]).signals).toEqual([]);
    expect(
      analyze([
        { type: 3, timestamp: 1, data: "junk" },
        { type: 99, timestamp: 2, data: null },
      ]).signals,
    ).toEqual([]);
  });
});

describe("pageTemplate and normalizeMessage", () => {
  it("drops queries and fragments and masks ids", () => {
    expect(pageTemplate("https://x.test/orders/123/items/550e8400-e29b-41d4-a716-446655440000?t=1#a")).toBe("/orders/:id/items/:id");
    expect(pageTemplate("/a/b?c")).toBe("/a/b");
    expect(pageTemplate("https://x.test")).toBe("/");
  });
  it("masks numbers, quoted values, urls and ids", () => {
    expect(normalizeMessage('Failed "abc" at https://x.test/a?b=1 id deadbeef12 line 42')).toBe("Failed <str> at <url> id <id> line <n>");
  });
});
