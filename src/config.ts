import { z } from "zod";

const ConfigSchema = z.object({
  DATABASE_URL: z.string().url(),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(3000),
  WORKER_PORT: z.coerce.number().int().positive().default(9091),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(120),
  /** Per ingest key: a browser SDK sends a chunk every few seconds per open tab, so this is much higher than the admin limit. */
  INGEST_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(6_000),
  TRUST_PROXY: z.stringbool().default(false),
  /** Salt for hashing end-user ids; raw ids are never stored. */
  USER_HASH_SALT: z.string().min(16),
  /** A session with no new chunk for this long is treated as ended and analyzed. */
  SESSION_IDLE_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .default(30 * 60_000),
  MAX_EVENTS_PER_CHUNK: z.coerce.number().int().min(10).max(50_000).default(5_000),
  MAX_CHUNKS_PER_SESSION: z.coerce.number().int().min(1).max(10_000).default(1_000),
  /** Linear: tickets are filed with this API key when a project targets Linear. */
  LINEAR_API_KEY: z.string().optional(),
  LINEAR_API_URL: z.url().default("https://api.linear.app/graphql"),
  /** Jira Cloud: base URL, account email and API token, when a project targets Jira. */
  JIRA_BASE_URL: z.url().optional(),
  JIRA_EMAIL: z.string().optional(),
  JIRA_API_TOKEN: z.string().optional(),
  TRACKER_TIMEOUT_MS: z.coerce.number().int().min(500).default(15_000),
  /** Ticket drafting by Claude is off unless a key is set; a template draft is used instead. */
  ANTHROPIC_API_KEY: z.string().optional(),
  DRAFT_MODEL: z.string().default("claude-opus-5-5"),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).default(120_000),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
  JOB_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(5),
  POLL_INTERVAL_MS: z.coerce.number().int().min(50).default(1000),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  /** Server-side cap per SQL statement; a runaway query fails instead of holding a connection. */
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).default(10_000),
  /** Hard deadline for graceful shutdown before the process exits non-zero. */
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).default(15_000),
  /** Comma-separated browser origins allowed by CORS (the sites whose sessions are recorded); unset means none. */
  CORS_ORIGINS: z
    .string()
    .default("")
    .transform((s) =>
      s
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.url())),
  /** Error tracking is off unless a Sentry DSN is set. */
  SENTRY_DSN: z.url().optional(),
  APP_ENV: z.enum(["development", "staging", "production"]).default("development"),
  /** Release identifier for error tracking; CI sets it to the git SHA. */
  GIT_SHA: z.string().max(64).optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Compose passes unset optional variables as "", which must mean "not configured".
  const parsed = ConfigSchema.safeParse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== "")));
  if (!parsed.success) throw new Error(`Invalid configuration: ${z.prettifyError(parsed.error)}`);
  const c = parsed.data;
  if (Boolean(c.JIRA_BASE_URL) !== Boolean(c.JIRA_EMAIL && c.JIRA_API_TOKEN))
    throw new Error("Invalid configuration: JIRA_BASE_URL, JIRA_EMAIL and JIRA_API_TOKEN must be set together");
  return c;
}

/** Which trackers this deployment can file into. */
export const trackers = (c: Pick<Config, "LINEAR_API_KEY" | "JIRA_BASE_URL">) => ({
  linear: Boolean(c.LINEAR_API_KEY),
  jira: Boolean(c.JIRA_BASE_URL),
});
