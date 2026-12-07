import { z } from "zod";
import { requestJson, TrackerError, type NewTicket, type Tracker } from "./tracker.js";

/** Jira project keys: validated at project creation, so they are safe inside JQL. */
export const JIRA_KEY = /^[A-Z][A-Z0-9_]{1,9}$/;

const Search = z.object({ issues: z.array(z.object({ key: z.string() })) });
const Created = z.object({ key: z.string() });

/**
 * Files tickets in Jira Cloud (REST v3). Jira has no idempotency key, so every ticket carries a label derived from the
 * bug, and filing first searches for it: a retry after a crash finds the ticket it already opened.
 */
export class JiraTracker implements Tracker {
  private readonly auth: string;

  constructor(private readonly o: { baseUrl: string; email: string; token: string; timeoutMs: number; fetchImpl?: typeof fetch }) {
    this.auth = `Basic ${Buffer.from(`${o.email}:${o.token}`).toString("base64")}`;
  }

  private call(path: string, method: "GET" | "POST", body?: object) {
    return requestJson(
      this.o.fetchImpl ?? fetch,
      new URL(path, this.o.baseUrl).toString(),
      {
        method,
        headers: { authorization: this.auth, accept: "application/json", "content-type": "application/json" },
        body: body && JSON.stringify(body),
      },
      this.o.timeoutMs,
      "Jira",
    );
  }

  async file(t: NewTicket) {
    if (!JIRA_KEY.test(t.target)) throw new TrackerError("Jira project key is invalid", false);
    const label = t.idempotencyKey.replace(/[^a-z0-9-]/gi, "").slice(0, 50);
    const browse = (key: string) => ({ id: key, url: new URL(`/browse/${key}`, this.o.baseUrl).toString() });

    const jql = `project = "${t.target}" AND labels = "${label}"`;
    const found = Search.safeParse(
      await this.call(`/rest/api/3/search/jql?${new URLSearchParams({ jql, fields: "key", maxResults: "1" })}`, "GET"),
    );
    if (!found.success) throw new TrackerError("Jira search reply did not match the expected shape", true);
    if (found.data.issues[0]) return browse(found.data.issues[0].key);

    const created = Created.safeParse(
      await this.call("/rest/api/3/issue", "POST", {
        fields: {
          project: { key: t.target },
          issuetype: { name: "Bug" },
          summary: t.title,
          description: t.adf,
          labels: ["session-recording", label],
        },
      }),
    );
    if (!created.success) throw new TrackerError("Jira create reply did not match the expected shape", true);
    return browse(created.data.key);
  }
}
