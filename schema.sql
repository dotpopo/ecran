CREATE TABLE app.channels (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE TABLE app.shots (
  id uuid PRIMARY KEY,
  idempotency_key uuid NOT NULL,
  channel_id uuid,
  sha256 text NOT NULL,
  object_path text NOT NULL UNIQUE,
  thumb_path text NOT NULL UNIQUE,
  width integer NOT NULL,
  height integer NOT NULL,
  bytes integer NOT NULL,
  status text NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX shots_idem_idx ON app.shots (idempotency_key);
CREATE INDEX shots_channel_idx ON app.shots (channel_id, created_at);
CREATE INDEX shots_created_idx ON app.shots (created_at);
