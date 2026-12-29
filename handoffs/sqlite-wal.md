# SQLite WAL for existing Snap Copy transfers

[API handoffs](README.md) · [Secure manifest](secure-manifest.md) · [Storage decision](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/sqlite-wal.md) · [Ops rollout](https://github.com/ricardosaracino/snap-copy-ops/blob/main/handoffs/sqlite-wal.md) · [Roadmap](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/ROADMAP.md#sqlite-wal)

**Implementation status for API 2.1.1** — [File storage and cleanup](../README.md#storage-and-cleanup)
use SQLite WAL for transfer access, Reverse Copy identifiers, compact Secure manifests, file slugs,
original and preview sizes and expiry. Only originals, thumbnails and staged uploads use the upload
roots. [Schema 2](../src/database/schema.ts) requires a clean installation. Local development uses
`./database/snapcopy.db` and production keeps the database outside the application. Use
[the installation instructions](../README.md#local-development) for the current version.
File UUIDs identify originals and previews on disk. Clients keep using `slug` for downloads,
previews and deletion. [Transfer receipts](transfer-receipts.md) and [burn after download](burn-after-download.md)
remain separate proposals.

**Proposed file API.** The following plan would expose the existing file UUIDs to clients
and remove `slug` from the schema and [file API](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/HTTP.md#file-uuids).
It requires a coordinated client update.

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
| `token_digest`  | TEXT      | Existing `access.json` field `digest`             |
| `receive_id`    | TEXT NULL | Existing `receiveId` marker for Reverse Copy      |
| `manifest_json` | TEXT NULL | Single validated v2 manifest for Secure transfers |
| `created_at`    | INTEGER   | Transfer creation time for new transfers          |
| `expires_at`    | INTEGER   | Current transfer deadline from `expiresAt`        |

Keep the `STRICT` installation and transfer tables, `UNIQUE(mode, uuid)`, token digest
validation, unique receive marker, manifest mode check and timestamp constraints. Only
`db:init` installs a fresh schema. Never initialize an existing volume on application startup.

### files

The target table stores one current publication per exact filename in a transfer. Keep the
existing globally unique `uuid`. Drop `slug` and `UNIQUE (transfer_id, slug)` together.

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
  every new publication. Keep a valid existing file UUID during import. Return the stored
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

1. Stage bytes and previews privately. Reserve new paths exclusively. Enforce global uniqueness
   in SQLite. Retry a UUID collision with a fresh value, within a bounded retry limit. Never
   overwrite an existing path or retry unrelated database errors as collisions.
2. Under the transfer lock, match the exact stored `filename` within that transfer using
   SQLite's binary comparison. Compare encrypted Secure names byte for byte. A
   different transfer can contain the same name. Preserve the existing single-file replacement
   behaviour and keep the previous publication readable until the replacement commits.
3. Recheck authorization, deadlines and capacity. In a short transaction replace the previous
   row with a fresh internal ID, file UUID and deadline. Persist cleanup information for the old
   paths. Roll back the transaction on failure. Avoid `INSERT OR REPLACE`, which could remove
   an unrelated row on UUID conflict.
4. Publish the response and existing notifications after commit. The previous UUID cannot
   address the replacement. Delete old bytes by their recorded UUID. Keep failed removals
   charged until cleanup succeeds. A retried request that republishes the same stored name
   leaves one current row.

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

- Replace `access.json` reads and writes in [transfer access](../src/common/transfer-access.ts)
  with row lookups and conditional updates. Retain the token format, digest comparison,
  transfer lock and [renewal rules](../README.md#transfer-and-file-deadlines). Only eligible
  successful authenticated operations renew a live transfer. Status checks, anonymous reads
  and failed operations cannot extend it.
- Keep the [Reverse Copy](../README.md#reverse-copy) receive deadline separate from transfer
  expiry. Persist the receive marker only. A restart ends writes, discards unused tickets,
  reclaims empty receive transfers and keeps published files readable until expiry.
- Follow the [Secure manifest handoff](secure-manifest.md). The client supplies the complete v2
  object. Validate and store one compact JSON value on the Secure transfer. Preserve first write,
  retry, conflict, reservation and pending-upload behaviour. Retire both JSON files after cutover.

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

API 2.1.1 starts with an empty database and empty upload roots. Follow the
[clean installation instructions](../README.md#local-development) for that release.
The offline import below belongs to the proposed client transition only.

- With traffic stopped and both storage roots backed up, import valid existing transfers using
  the existing access and manifest validators. Preserve mode, UUID, token digest, exact deadline
  and receive marker. For legacy files calculate expiry from the original
  modification time and pre-migration retention. Do not restart a clock at import.
- For a database with the previous file schema, check for duplicate `(transfer_id, filename)`
  pairs and invalid UUIDs before upgrading. Stop on conflicts. Rebuild the table transactionally
  using the target definition. Copy IDs, UUIDs, exact names, sizes and timestamps explicitly,
  preserve the previous AUTOINCREMENT high-water mark, recreate the indexes and verify row
  counts, foreign keys and integrity. Never rerun `db:init`
  over existing data.
- For filesystem-only files, decode the original Standard name with the existing codec and
  preserve Secure names verbatim. Allocate a UUID once per imported file. If a legacy transfer
  lacks a creation time, use the recorded import time only for still-live transfers and keep
  the original expiry unchanged. Reclaim expired transfers without extending access.
- Journal each source path and destination UUID before moving any original or preview. Resume
  interrupted imports from the same mapping. Verify both preview sizes, bytes, names, links
  and deadlines before removing old paths. Prevent a new path from clobbering an old one.
- Distinguish an unpublished Secure manifest from a damaged one. Stop on malformed records,
  path conflicts or inconsistent counts. Check rows, bytes, reservations, expiry and manifest
  values against the source. Repeated or interrupted imports must not duplicate records or
  resurrect deleted transfers. Mark import complete before retiring legacy JSON files.
- After verification, make SQLite authoritative. Never fall back to stale sidecars or rebuild
  access from loose files. Keep the rollback copy outside both roots. Follow the
  [Ops rollback criteria](https://github.com/ricardosaracino/snap-copy-ops/blob/main/handoffs/sqlite-wal.md#5-rollback-criteria).
- File operations and SQL commits can fail independently. Persist pending work before replacing
  or deleting bytes. Use distinct staging or retirement paths per operation so recovery cannot
  unlink a replacement. Keep incomplete files unavailable. Reconcile pending operations, missing
  files, orphaned previews and abandoned staging in [startup restoration](../src/transfer/transfer-storage.ts)
  before accepting requests. A deleted transfer must stay inaccessible during cleanup retries.

## Acceptance

For the current API, initialize an empty temporary database and reopen populated storage
twice. Verify that missing or incompatible storage stops startup. Check both transfer
modes, manifest reservations, sender renewals, fixed file deadlines and Reverse Copy
write restrictions across restarts.

For the proposed file UUID transition, run `npm run check` and the shared
[DB checks](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#sqlite-wal-recovery) against real temporary
databases. Include a pre-migration link in each mode, same UUID across modes, renewal during
cleanup, replacement at expiry, concurrent uploads, restart with and without a manifest,
interrupted imports, failed unlinks, disk full, lock contention and missing or incompatible
database files. Force a UUID collision and verify an unrelated file survives. Test the
[client transition](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/HTTP.md#client-transition) and both sides of a
same-name replacement. Verify that stale reads, deletes and cleanup cannot affect the new file.
