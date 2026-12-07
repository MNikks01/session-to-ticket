-- Stored responses for Idempotency-Key retries on create endpoints; rows older than 24 h are replaced on reuse.
CREATE TABLE idempotency_keys (
  api_key_id    bigint NOT NULL REFERENCES api_keys(id),
  key           text NOT NULL,
  request_hash  char(64) NOT NULL,
  status_code   int,
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (api_key_id, key)
);
CREATE INDEX idempotency_keys_created_idx ON idempotency_keys (created_at);
