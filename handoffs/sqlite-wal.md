# SQLite WAL for existing Snap Copy transfers

[API handoffs](README.md) · [Secure manifest](secure-manifest.md) · [Storage decision](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/sqlite-wal.md) · [Ops rollout](https://github.com/ricardosaracino/snap-copy-ops/blob/main/handoffs/sqlite-wal.md) · [Roadmap](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/ROADMAP.md#sqlite-wal)

[Schema 3](../src/database/schema.ts) stores transfer access, Reverse Copy identifiers,
Secure manifests, filenames, file UUIDs, sizes and expiry. Only originals, previews and staged
uploads use the upload roots. Use [File UUIDs](file-uuids.md) for the HTTP contract and the
[installation guide](../README.md#local-development) for a fresh database. The API, Web,
Android and Windows use the same UUID-only contract.

## Storage ownership

| Location       | Responsibility                                                                                                                |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `transfers`    | Internal primary key, unique `(mode, uuid)`, `token_digest`, `expires_at`, optional `receive_id` and optional `manifest_json` |
| `files`        | Internal ID, transfer foreign key, unique file UUID, filename, original and preview sizes, publication time and fixed expiry  |
| Upload roots   | Originals, previews and temporary upload bytes. Retain path validation, separate mode roots and private permissions.          |
| Process memory | Active uploads, pending byte reservations, operation queues, receive sessions, sockets and unused tickets                     |

Preserve the [v2.1 transfer flow](../README.md#reverse-copy), sender permissions and encryption
format. Keep SQL in the shared NestJS persistence provider for both modes.

Use UTC epoch milliseconds internally and retain ISO 8601 HTTP values. Keep integer keys
private to SQLite. Store no raw write tokens, passphrases, unwrapped keys or decrypted Secure
filenames. Treat Standard filenames and all file identifiers as sensitive.

## Database schema

### transfers

| Column          | Type      | Description                                       |
| --------------- | --------- | ------------------------------------------------- |
| `id`            | INTEGER   | Internal primary key                              |
| `uuid`          | TEXT      | Existing normalized transfer UUID                 |
| `mode`          | TEXT      | Standard or Secure                                |
| `token_digest`  | TEXT      | Write token digest                                |
| `receive_id`    | TEXT NULL | Existing `receiveId` marker for Reverse Copy      |
| `manifest_json` | TEXT NULL | Single validated v2 manifest for Secure transfers |
| `created_at`    | INTEGER   | Transfer creation time for new transfers          |
| `expires_at`    | INTEGER   | Current transfer deadline from `expiresAt`        |

Keep the `STRICT` installation and transfer tables, `UNIQUE(mode, uuid)`, token digest
validation, unique receive marker, manifest mode check and timestamp constraints. Only
`db:init` installs a fresh schema. Never initialize an existing volume on application startup.

### files

The table stores one current publication per exact filename in a transfer. Keep the
globally unique `uuid` separate from the per-transfer replacement key `(transfer_id, filename)`.

```sql
CREATE TABLE files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transfer_id INTEGER NOT NULL REFERENCES transfers(id) ON DELETE CASCADE,
  uuid TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  thumbnail_bytes INTEGER NOT NULL CHECK (thumbnail_bytes >= 0),
  thumbnail_large_bytes INTEGER NOT NULL CHECK (thumbnail_large_bytes >= 0),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  UNIQUE (transfer_id, filename)
) STRICT;

CREATE INDEX idx_files_expires_at ON files(expires_at);
CREATE INDEX idx_files_transfer_id ON files(transfer_id, expires_at);
```

Keep the existing `idx_transfers_expires_at` index. Use parameterized queries and enable
foreign keys on every connection. The UUID constraint already supplies its unique index.

## File UUIDs

- Generate a canonical 36-character lowercase UUID v4 with Node's `randomUUID()` from `node:crypto` for
  every new publication. Return the stored
  value as `uuid` on upload and listing. Repeated reads and restarts must keep it stable.
- Use the file UUID as the original's basename and preview directory name under the existing
  mode and transfer roots. Derive paths from validated records. Keep the current symlink and
  path checks. A client filename must never become a storage path.
- Validate the file UUID and resolve it with the transfer UUID and mode. Enforce permissions,
  transfer access and file expiry on every original, preview and delete operation. A missing,
  expired, replaced or wrong-transfer file returns `404`. The UUID alone grants no access.
- Persist the exact Standard upload name before display sanitization. Apply existing safe
  filename rules to listings and download attachments. In Secure mode store the client's
  encrypted multipart name unchanged in `filename`. Keep it as the client input for decrypting
  names, originals and previews. Never substitute the UUID into the encryption context.

### Publication and replacement

1. Stage the original and previews privately. Under the transfer lock, match the exact
   stored filename. Standard uses the original UTF-8 name. Secure uses the encrypted
   multipart name. Each transfer has its own namespace.
2. Allocate a fresh UUID and check the destination before publishing. SQLite enforces global
   uniqueness. If publication or the database write fails, discard the staged replacement
   and keep the previous file available.
3. In one transaction renew access and upsert the file on `(transfer_id, filename)` with a
   fresh internal ID, UUID, sizes and deadlines. Never use `INSERT OR REPLACE`, which could
   remove an unrelated row on a UUID conflict.
4. After commit, discard superseded bytes by their old UUID and notify the receiver. Retain
   failed removals in the storage budget. Stale reads and deletes return `404`.

## Open and verify the database

1. Use one NestJS provider for both transfer modes and one API process. Validate the private
   `DATABASE_PATH` outside both upload roots, the web root and application directories. Production
   target is `/var/lib/snapcopy/v2/database/snapcopy.db`. Reuse the
   [path checks](../src/transfer/transfer-paths.ts). Reject overlap, unsafe links and unexpected
   files. Keep the setting out of `GET /environment`.
2. Verify the actual binding using `SELECT sqlite_version()`. Require the
   [WAL-reset fix](https://sqlite.org/wal.html) in SQLite 3.51.3 or later, or a verified patched
   build. Use `db:init` only on a verified fresh volume. On subsequent starts require the expected
   database identity and a compatible schema. A missing database must never trigger an empty reset.
3. Set WAL outside a transaction. Apply and verify the settings below on every connection. Start
   with automatic checkpoints. Install the schema and its version in the same transaction
   under a single writer. Reconcile the database and storage roots before accepting requests.
4. Keep synchronous waits off the NestJS request thread. Bound the work queue and lock wait.
   Keep transactions short. Never hold a transaction during streaming, rendering or socket I/O.
   Drain work and close the provider on shutdown.

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
```

## Transfer access and manifest

- Use row lookups and conditional updates for [transfer access](../src/common/transfer-access.ts). Retain the token format, digest comparison,
  transfer lock and [renewal rules](../README.md#transfer-and-file-deadlines). Only eligible
  successful authenticated operations renew a live transfer. Status checks, anonymous reads
  and failed operations cannot extend it.
- Keep the [Reverse Copy](../README.md#reverse-copy) receive deadline separate from transfer
  expiry. Persist the receive marker only. A restart ends writes, discards unused tickets,
  reclaims empty receive transfers and keeps published files readable until expiry.
- Follow the [Secure manifest handoff](secure-manifest.md). The client supplies the complete v2
  object. Validate and store one compact JSON value on the Secure transfer. Preserve first write,
  retry, conflict, reservation and pending-upload behaviour.

## Files and expiry

1. At publication calculate the fixed deadline from the completion timestamp plus the current
   `UPLOAD_RETENTION_MINUTES`. Persist it once. Transfer renewal, restart and later configuration
   changes must leave existing file deadlines intact. A replacement gets its own deadline.
2. Keep the [manager](../src/transfer/transfer-manager.ts) responsible for per-transfer ordering.
   The [reader](../src/transfer/transfer-reader.ts) checks both deadlines and current file identity.
   Omit expired entries from listings and reject new original, preview and single-file delete
   requests with `404` immediately. Preserve already streaming downloads.
3. Use indexed due rows for the existing [minute sweep](../src/cleanup.service.ts) and reclaim
   expired bytes before rejecting capacity-limited uploads. Recheck identity under the transfer
   lock before removal. Delete the correct original and previews. Retain failed cleanup work
   and its byte charge until removal succeeds.
4. Preserve all existing file, transfer and storage limits. Count the equivalent compact access
   record against the shared budget and the manifest against both applicable budgets. Keep
   original, preview, staged and reserved bytes accounted for without duplication. Track database
   and WAL disk headroom separately. Rebuild committed totals on restart.

Bind the current UTC time in milliseconds to the file sweep query. Process expired transfers
separately. Recheck the internal ID and UUID under the transfer lock. Before cascading a
transfer deletion, durably record the file UUIDs and sizes needed to retry disk cleanup.
Foreign-key cascades remove database rows only.

```sql
SELECT id, transfer_id, uuid
FROM files
WHERE expires_at <= ?;
```

## Cutover and recovery

Start with empty upload roots and a new database directory. Build the API and run
`npm run db:init` once as described in [local development](../README.md#local-development).
Deploy the UUID-based clients together with the API. There is no import step.

On restart, require a matching identity and schema 3. Never initialize or reset storage
automatically. Reconcile missing originals, orphaned preview directories and abandoned
staging in [startup restoration](../src/transfer/transfer-storage.ts) before serving files.
Do not rebuild transfer access from loose files.

## Acceptance

Run `npm run check` with a temporary database. Reopen populated storage twice and confirm
that file identifiers, sizes, manifests and deadlines survive. Check both modes, write
authorization, expiry and Reverse Copy across restarts. Reject mismatched identity or schema
without resetting the database. Test same-name replacements, failed writes, concurrent
uploads, cleanup retries and the [file UUID scenarios](file-uuids.md#acceptance).
