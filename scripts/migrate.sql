CREATE TABLE IF NOT EXISTS pastes (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ttl_seconds INTEGER,
  max_views INTEGER,
  view_count INTEGER NOT NULL DEFAULT 0,
  expire_at TIMESTAMPTZ,
  title TEXT,
  language TEXT DEFAULT 'plaintext',
  password TEXT
);

CREATE INDEX IF NOT EXISTS pastes_expire_at_idx ON pastes(expire_at);
