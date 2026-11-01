-- PRD §9: direct-to-R2 upload authorization records.
-- One row per signed PUT; `complete` verifies the object with HEAD before any
-- public URL is handed out. CockroachDB-compatible: uuid-as-text ids, timestamptz,
-- no partial indexes required for correctness (the sweep tolerates misses).

CREATE TABLE IF NOT EXISTS media_uploads (
  id          TEXT        PRIMARY KEY,
  user_id     TEXT        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT        NOT NULL,
  s3_key      TEXT        NOT NULL,
  content_type TEXT       NOT NULL,
  claimed_size BIGINT     NOT NULL DEFAULT 0,
  max_size     BIGINT     NOT NULL,
  actual_size  BIGINT,
  status       TEXT       NOT NULL DEFAULT 'authorized',
  public_url   TEXT,
  expires_at   TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_media_upload_user_status ON media_uploads (user_id, status);
CREATE INDEX IF NOT EXISTS idx_media_upload_sweep       ON media_uploads (status, expires_at);
