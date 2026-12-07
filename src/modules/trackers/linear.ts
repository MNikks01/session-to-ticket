import { createHash } from "node:crypto";
import { z } from "zod";
import { requestJson, TrackerError, type NewTicket, type Tracker } from "./tracker.js";

/** A UUID v4-shaped id derived from the key: Linear accepts a client-chosen issue id, which makes creation idempotent. */
export function stableUuid(key: string): string {
  const h = createHash("sha256").update(key).digest("hex").split("");
  h[12] = "4";
  h[16] = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  const s = h.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

const Issue = z.object({ id: z.string(), identifier: z.string(), url: z.url() });
const Reply = z.object({
  data: z
    .object({
      issue: Issue.nullish(),
      issueCreate: z.object({ success: z.boolean(), issue: Issue.nullish() }).nullish(),
    })
    .nullish(),
  errors: z.array(z.object({ message: z.string(), extensions: z.object({ code: z.string().optional() }).loose().optional() })).optional(),
});

const FIND = "query Find($id: String!) { issue(id: $id) { id identifier url } }";
const CREATE = "mutation Create($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url } } }";

/** Files tickets in Linear through its GraphQL API: looks the deterministic id up first, then creates it. */
export class LinearTracker implements Tracker {
  constructor(private readonly o: { apiKey: string; url: string; timeoutMs: number; fetchImpl?: typeof fetch }) {}

  private async gql(query: string, variables: object) {
    const raw = await requestJson(
      this.o.fetchImpl ?? fetch,
      this.o.url,
      {
        method: "POST",
        headers: { authorization: this.o.apiKey, "content-type": "application/json" },
        body: JSON.stringify({ query, variables }),
      },
      this.o.timeoutMs,
      "Linear",
      true,
    );
    const reply = Reply.safeParse(raw);
    if (!reply.success) throw new TrackerError("Linear reply did not match the expected shape", true);
    return reply.data;
  }

  async file(t: NewTicket) {
    const id = stableUuid(t.idempotencyKey);
    const found = await this.gql(FIND, { id });
    if (found.data?.issue) return { id: found.data.issue.identifier, url: found.data.issue.url };
    const notFound = found.errors?.every((e) => /not found/i.test(e.message)) ?? true;
    if (!notFound)
      throw new TrackerError(
        `Linear: ${found.errors![0]!.message}`,
        found.errors!.some((e) => e.extensions?.code === "RATELIMITED"),
      );

    const created = await this.gql(CREATE, { input: { id, teamId: t.target, title: t.title, description: t.markdown } });
    const issue = created.data?.issueCreate?.issue;
    if (created.data?.issueCreate?.success && issue) return { id: issue.identifier, url: issue.url };
    const errors = created.errors ?? [];
    throw new TrackerError(
      `Linear: ${errors[0]?.message ?? "issue was not created"}`,
      errors.some((e) => e.extensions?.code === "RATELIMITED"),
    );
  }
}
