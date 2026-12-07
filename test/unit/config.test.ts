import { describe, expect, it } from "vitest";
import { loadConfig, trackers } from "../../src/config.js";

const base = { DATABASE_URL: "postgres://u:p@localhost:5432/db", USER_HASH_SALT: "0123456789abcdef" };

describe("loadConfig", () => {
  it("applies safe defaults", () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({ PORT: 3000, SESSION_IDLE_MS: 1_800_000, JOB_MAX_ATTEMPTS: 5 });
    expect(trackers(c)).toEqual({ linear: false, jira: false });
  });
  it("treats empty strings as unset", () => {
    const c = loadConfig({ ...base, ANTHROPIC_API_KEY: "", LINEAR_API_KEY: "", JIRA_BASE_URL: "" });
    expect(c.ANTHROPIC_API_KEY).toBeUndefined();
    expect(trackers(c)).toEqual({ linear: false, jira: false });
  });
  it("fails fast on bad or partial values", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ ...base, USER_HASH_SALT: "short" })).toThrow(/USER_HASH_SALT/);
    expect(() => loadConfig({ ...base, JIRA_BASE_URL: "https://acme.atlassian.net" })).toThrow(/set together/);
    const jira = loadConfig({ ...base, JIRA_BASE_URL: "https://acme.atlassian.net", JIRA_EMAIL: "a@b.c", JIRA_API_TOKEN: "t" });
    expect(trackers(jira).jira).toBe(true);
  });
});
