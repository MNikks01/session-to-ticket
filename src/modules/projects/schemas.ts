import { z } from "zod";
import { JIRA_KEY } from "../trackers/jira.js";

export const TrackerConfig = z.discriminatedUnion("type", [
  /** No tracker: tickets are drafted and readable through the API. */
  z.object({ type: z.literal("none") }),
  z.object({ type: z.literal("linear"), teamId: z.string().trim().min(1).max(100) }),
  z.object({ type: z.literal("jira"), projectKey: z.string().trim().regex(JIRA_KEY, "must be a Jira project key such as WEB") }),
]);

export const NewProject = z.object({
  name: z.string().trim().min(1).max(200),
  tracker: TrackerConfig.default({ type: "none" }),
  /** File a ticket only once this many sessions hit the same bug, to keep one-off noise out of the tracker. */
  minSessions: z.number().int().min(1).max(1_000).default(1),
});
export type NewProject = z.infer<typeof NewProject>;
