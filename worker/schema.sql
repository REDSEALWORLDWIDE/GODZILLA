CREATE TABLE IF NOT EXISTS mods (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  description TEXT NOT NULL,
  creator     TEXT NOT NULL,
  creator_key TEXT NOT NULL,
  image_key   TEXT NOT NULL,
  image_type  TEXT NOT NULL,
  file_key    TEXT NOT NULL,
  file_name   TEXT NOT NULL,
  file_size   INTEGER NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending',   -- pending | approved | denied
  ip          TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  reviewed_at INTEGER,
  downloads   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_mods_status  ON mods(status, created_at);
CREATE INDEX IF NOT EXISTS idx_mods_creator ON mods(creator_key);
CREATE INDEX IF NOT EXISTS idx_mods_ip      ON mods(ip, created_at);

CREATE TABLE IF NOT EXISTS bans (
  ip         TEXT PRIMARY KEY,
  reason     TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS login_fails (
  ip           TEXT PRIMARY KEY,
  count        INTEGER NOT NULL,
  first_at     INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0
);
