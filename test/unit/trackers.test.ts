import { describe, expect, it } from "vitest";
import { JiraTracker } from "../../src/modules/trackers/jira.js";
import { LinearTracker, stableUuid } from "../../src/modules/trackers/linear.js";
import { TrackerError, type NewTicket } from "../../src/modules/trackers/tracker.js";

const ticket: NewTicket = { idempotencyKey: "session-bug-7", target: "TEAM", title: "Bug", markdown: "body", adf: { type: "doc" } };

/** A fetch that answers from a queue of responses and records what it was sent. */
function fakeFetch(...replies: (Response | Error)[]) {
  const sent: { url: string; init: RequestInit; body: unknown }[] = [];
  const impl: typeof fetch = (input, init = {}) => {
    const url = input instanceof Request ? input.url : input.toString();
    sent.push({ url, init, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
    const next = replies.shift();
    if (!next) throw new Error("unexpected request");
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  };
  return { impl, sent };
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("stableUuid", () => {
  it("is a deterministic UUID v4 per key", () => {
    expect(stableUuid("a")).toBe(stableUuid("a"));
    expect(stableUuid("a")).not.toBe(stableUuid("b"));
    expect(stableUuid("a")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("LinearTracker", () => {
  const linear = (f: ReturnType<typeof fakeFetch>) =>
    new LinearTracker({ apiKey: "lin_key", url: "https://api.linear.test/graphql", timeoutMs: 1000, fetchImpl: f.impl });
  const issue = { id: "x", identifier: "TEAM-12", url: "https://linear.app/t/issue/TEAM-12" };

  it("creates the issue under a client-chosen id when none exists", async () => {
    const f = fakeFetch(
      json({ data: null, errors: [{ message: "Entity not found: Issue" }] }, 400),
      json({ data: { issueCreate: { success: true, issue } } }),
    );
    await expect(linear(f).file(ticket)).resolves.toEqual({ id: "TEAM-12", url: issue.url });
    expect(f.sent[0]!.init.headers).toMatchObject({ authorization: "lin_key" });
    expect(f.sent[1]!.body).toMatchObject({
      variables: { input: { id: stableUuid("session-bug-7"), teamId: "TEAM", title: "Bug", description: "body" } },
    });
    expect(f.sent[0]!.init.redirect).toBe("error");
  });
  it("returns the existing issue on a retry instead of creating a second one", async () => {
    const f = fakeFetch(json({ data: { issue } }));
    await expect(linear(f).file(ticket)).resolves.toEqual({ id: "TEAM-12", url: issue.url });
    expect(f.sent).toHaveLength(1);
  });
  it("marks rate limits, 5xx and timeouts retryable and auth errors not", async () => {
    const rate = fakeFetch(json({ errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }] }, 400));
    await expect(linear(rate).file(ticket)).rejects.toMatchObject({ retryable: true });
    await expect(linear(fakeFetch(json({}, 503))).file(ticket)).rejects.toMatchObject({ retryable: true });
    await expect(linear(fakeFetch(new TypeError("fetch failed"))).file(ticket)).rejects.toMatchObject({ retryable: true });
    await expect(linear(fakeFetch(json({ errors: [{ message: "Authentication required" }] }, 401))).file(ticket)).rejects.toMatchObject({
      retryable: false,
    });
  });
});

describe("JiraTracker", () => {
  const jira = (f: ReturnType<typeof fakeFetch>) =>
    new JiraTracker({ baseUrl: "https://acme.atlassian.test", email: "bot@acme.test", token: "tok", timeoutMs: 1000, fetchImpl: f.impl });
  const jt = { ...ticket, target: "WEB" };

  it("searches for the bug's label, then creates a Bug with it", async () => {
    const f = fakeFetch(json({ issues: [] }), json({ key: "WEB-3" }, 201));
    await expect(jira(f).file(jt)).resolves.toEqual({ id: "WEB-3", url: "https://acme.atlassian.test/browse/WEB-3" });
    expect(new URL(f.sent[0]!.url).searchParams.get("jql")).toBe('project = "WEB" AND labels = "session-bug-7"');
    expect(f.sent[0]!.url).toContain("/rest/api/3/search/jql");
    expect(f.sent[1]!.body).toMatchObject({
      fields: { project: { key: "WEB" }, issuetype: { name: "Bug" }, labels: ["session-recording", "session-bug-7"] },
    });
    expect(f.sent[1]!.init.headers).toMatchObject({ authorization: `Basic ${Buffer.from("bot@acme.test:tok").toString("base64")}` });
  });
  it("returns the ticket a crashed attempt already opened", async () => {
    const f = fakeFetch(json({ issues: [{ key: "WEB-2" }] }));
    await expect(jira(f).file(jt)).resolves.toMatchObject({ id: "WEB-2" });
    expect(f.sent).toHaveLength(1);
  });
  it("refuses an invalid project key before any request and maps errors", async () => {
    const f = fakeFetch();
    await expect(jira(f).file({ ...jt, target: 'WEB" OR 1=1' })).rejects.toBeInstanceOf(TrackerError);
    expect(f.sent).toHaveLength(0);
    await expect(jira(fakeFetch(json({}, 429))).file(jt)).rejects.toMatchObject({ retryable: true });
    await expect(jira(fakeFetch(json({}, 403))).file(jt)).rejects.toMatchObject({ retryable: false });
  });
});
