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
    delivery_json TEXT CHECK (delivery_json IS NULL OR json_valid(delivery_json)),
    manifest_json TEXT CHECK (manifest_json IS NULL OR mode = 'secure'),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
    CHECK ((receive_id IS NULL) != (delivery_json IS NULL)),
    UNIQUE (mode, uuid)
  ) STRICT;

  CREATE TABLE files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    transfer_id INTEGER NOT NULL REFERENCES transfers(id) ON DELETE CASCADE,
    uuid TEXT NOT NULL UNIQUE,
    filename TEXT NOT NULL,
    burn INTEGER NOT NULL DEFAULT 0 CHECK (burn IN (0, 1)),
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    thumbnail_bytes INTEGER NOT NULL CHECK (thumbnail_bytes >= 0),
    thumbnail_large_bytes INTEGER NOT NULL CHECK (thumbnail_large_bytes >= 0),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
    UNIQUE (transfer_id, filename)
  ) STRICT;

  CREATE TABLE delivery_claims (
    digest TEXT PRIMARY KEY,
    file_uuid TEXT NOT NULL REFERENCES files(uuid) ON DELETE CASCADE,
    stage TEXT NOT NULL CHECK (stage IN ('streaming', 'sent', 'confirmed'))
  ) STRICT;

  CREATE INDEX idx_claim_file ON delivery_claims(file_uuid, stage);

  CREATE TABLE receipts (
    transfer_id INTEGER NOT NULL REFERENCES transfers(id) ON DELETE CASCADE,
    file_uuid TEXT PRIMARY KEY,
    digest TEXT NOT NULL,
    saved_at INTEGER NOT NULL,
    burned INTEGER NOT NULL CHECK (burned IN (0, 1))
  ) STRICT;

  CREATE INDEX idx_receipt_transfer ON receipts(transfer_id, saved_at);

  CREATE INDEX idx_transfers_expires_at ON transfers(expires_at);
  CREATE INDEX idx_files_expires_at ON files(expires_at);
  CREATE INDEX idx_files_transfer_id ON files(transfer_id, expires_at);
`;
