// UTC epoch milliseconds. Only db:init installs the current schema.
export const schema = `
  CREATE TABLE installation (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    identity TEXT NOT NULL
  ) STRICT;

  CREATE TABLE transfers (
    id INTEGER PRIMARY KEY,
    uuid TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('standard', 'secure')),
    token_digest TEXT NOT NULL CHECK (
      length(token_digest) = 64 AND token_digest NOT GLOB '*[^0-9a-f]*'
    ),
    receive_id TEXT UNIQUE,
    manifest_json TEXT CHECK (manifest_json IS NULL OR mode = 'secure'),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
    UNIQUE (mode, uuid)
  ) STRICT;

  CREATE TABLE files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    transfer_id INTEGER NOT NULL REFERENCES transfers(id) ON DELETE CASCADE,
    uuid TEXT NOT NULL UNIQUE,
    slug TEXT NOT NULL,
    filename TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    thumbnail_bytes INTEGER NOT NULL CHECK (thumbnail_bytes >= 0),
    thumbnail_large_bytes INTEGER NOT NULL CHECK (thumbnail_large_bytes >= 0),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
    UNIQUE (transfer_id, slug)
  ) STRICT;

  CREATE INDEX idx_transfers_expires_at ON transfers(expires_at);
  CREATE INDEX idx_files_expires_at ON files(expires_at);
  CREATE INDEX idx_files_transfer_id ON files(transfer_id, expires_at);
`;
