CREATE TABLE api_keys (
  id          bigserial PRIMARY KEY,
  name        text NOT NULL,
  key_hash    char(64) NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);

-- An app whose sessions are recorded. The ingest key is public (it ships in the browser), write-only and stored hashed.
CREATE TABLE projects (
  id               bigserial PRIMARY KEY,
  api_key_id       bigint NOT NULL REFERENCES api_keys(id),
  name             text NOT NULL,
  ingest_key_hash  char(64) NOT NULL UNIQUE,
  tracker          text NOT NULL CHECK (tracker IN ('none', 'linear', 'jira')),
  tracker_target   text NOT NULL DEFAULT '',
  min_sessions     int NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (api_key_id, name)
);

-- One recorded browser session. Open while chunks arrive; analyzed once it ends or goes idle (a queue job).
CREATE TABLE sessions (
  id             bigserial PRIMARY KEY,
  project_id     bigint NOT NULL REFERENCES projects(id),
  external_id    text NOT NULL,
  user_hash      char(64),
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'analyzing', 'done', 'failed')),
  attempts       int NOT NULL DEFAULT 0,
  locked_until   timestamptz,
  chunks         int NOT NULL DEFAULT 0,
  events         int NOT NULL DEFAULT 0,
  started_at     timestamptz NOT NULL DEFAULT now(),
  last_event_at  timestamptz NOT NULL DEFAULT now(),
  ended_at       timestamptz,
  signals        int,
  error          text,
  analyzed_at    timestamptz,
  UNIQUE (project_id, external_id)
);
CREATE INDEX sessions_open_idx ON sessions (last_event_at) WHERE status = 'open';
CREATE INDEX sessions_ended_idx ON sessions (ended_at) WHERE status = 'open' AND ended_at IS NOT NULL;
CREATE INDEX sessions_stale_idx ON sessions (locked_until) WHERE status = 'analyzing';

-- Raw rrweb events, kept only until the session is analyzed; a client retry of the same chunk is a no-op.
CREATE TABLE session_chunks (
  session_id   bigint NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq          int NOT NULL,
  events       jsonb NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, seq)
);

-- One suspected bug per project and fingerprint (signal kind, page, element or message), across sessions.
-- ticket_status: waiting (fewer sessions than the project's threshold), pending (queued to file), filed, drafted (no tracker), failed.
CREATE TABLE bugs (
  id             bigserial PRIMARY KEY,
  project_id     bigint NOT NULL REFERENCES projects(id),
  fingerprint    char(64) NOT NULL,
  kind           text NOT NULL,
  page           text NOT NULL,
  subject        text NOT NULL,
  sessions       int NOT NULL DEFAULT 0,
  occurrences    int NOT NULL DEFAULT 0,
  first_seen     timestamptz NOT NULL DEFAULT now(),
  last_seen      timestamptz NOT NULL DEFAULT now(),
  ticket_status  text NOT NULL DEFAULT 'waiting' CHECK (ticket_status IN ('waiting', 'pending', 'filing', 'filed', 'drafted', 'failed')),
  attempts       int NOT NULL DEFAULT 0,
  run_after      timestamptz NOT NULL DEFAULT now(),
  locked_until   timestamptz,
  draft          jsonb,
  external_id    text,
  external_url   text,
  error          text,
  UNIQUE (project_id, fingerprint)
);
CREATE INDEX bugs_project_idx ON bugs (project_id, last_seen DESC);
CREATE INDEX bugs_pending_idx ON bugs (run_after, id) WHERE ticket_status = 'pending';
CREATE INDEX bugs_stale_idx ON bugs (locked_until) WHERE ticket_status = 'filing';

-- The evidence from each session that showed a bug: the steps that led to it.
CREATE TABLE bug_sessions (
  bug_id      bigint NOT NULL REFERENCES bugs(id),
  session_id  bigint NOT NULL REFERENCES sessions(id),
  evidence    jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bug_id, session_id)
);
