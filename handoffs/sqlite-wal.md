# SQLite WAL for existing Snap Copy transfers

[API handoffs](README.md) · [Secure manifest](secure-manifest.md) · [Storage decision](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/sqlite-wal.md) · [Ops rollout](https://github.com/ricardosaracino/snap-copy-ops/blob/main/handoffs/sqlite-wal.md) · [Roadmap](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/ROADMAP.md#sqlite-wal)

**Implementation handoff for the existing v2 API.** Store transfer access, per-file expiry,
sizes and Secure Copy manifests in one local SQLite database. Preserve Standard, Secure and
Reverse Copy behaviour, HTTP responses and live notifications. The running implementation
still uses the [filesystem layout](../README.md#storage-and-cleanup).

## Storage ownership

| Location       | Responsibility                                                                                                                |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `transfers`    | Internal primary key, unique `(mode, uuid)`, `token_digest`, `expires_at`, optional `receive_id` and optional `manifest_json` |
| `files`        | Internal file ID, transfer foreign key, current slug, original and preview sizes, publication time, fixed `expires_at`        |
| Upload roots   | Originals, previews and temporary upload bytes. Retain path validation, separate mode roots and private permissions.          |
| Process memory | Active uploads, pending byte reservations, operation queues, receive sessions, sockets and unused tickets                     |

Use UTC epoch milliseconds internally and retain the existing ISO 8601 HTTP values. Index file and
transfer deadlines separately. Enforce one current file per transfer and slug. Use a fresh internal
file ID for replacements. Treat Standard slugs as sensitive because they encode the original name.
Store no additional plaintext names, raw write tokens, passphrases or unwrapped keys.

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

Enforce `UNIQUE(mode, uuid)`. Require a null manifest for Standard transfers. Legacy access
records lack a creation timestamp. Allow `created_at` to be null for those imports if the
original time is unknown. Never derive it from a renewed deadline.

### files

| Column                  | Type    | Description                                           |
| ----------------------- | ------- | ----------------------------------------------------- |
| `id`                    | INTEGER | Internal primary key identifying a single publication |
| `transfer_id`           | INTEGER | Foreign key to `transfers.id`                         |
| `slug`                  | TEXT    | Existing encoded storage name                         |
| `size_bytes`            | INTEGER | Original file size                                    |
| `thumbnail_bytes`       | INTEGER | Thumbnail size, zero when absent                      |
| `thumbnail_large_bytes` | INTEGER | Large thumbnail size, zero when absent                |
| `created_at`            | INTEGER | Upload completion time                                |
| `expires_at`            | INTEGER | Fixed file deadline                                   |

Enforce `UNIQUE(transfer_id, slug)`. Record sizes in bytes. Use parameterized queries and
verify index usage on both expiry paths.

```sql
CREATE INDEX idx_transfers_expires_at ON transfers(expires_at);
CREATE INDEX idx_files_expires_at ON files(expires_at);
CREATE INDEX idx_files_transfer_id ON files(transfer_id);
```

## Open and verify the database

1. Use one NestJS provider for both transfer modes and one API process. Validate the private
   `DATABASE_PATH` outside both upload roots, the web root and application directories. Production
   target is `/var/lib/snapcopy/v2/database/snapcopy.db`. Reuse the
   [path checks](../src/transfer/transfer-paths.ts). Reject overlap, unsafe links and unexpected
   files. Keep the setting out of `GET /environment`.
2. Verify the actual binding using `SELECT sqlite_version()`. Require the
   [WAL-reset fix](https://sqlite.org/wal.html) in SQLite 3.51.3 or later, or a verified patched
   build. Use one explicit initialization procedure. On subsequent starts require the expected
   database identity and a compatible schema. A missing database must never trigger an empty reset.
3. Set WAL outside a transaction. Apply and verify the settings below on every connection. Start
   with automatic checkpoints. Run versioned migrations under a single writer, advancing the
   schema version in the same transaction as each migration. Refuse readiness on failure.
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
separately. Keep a file row until the original and its previews have been removed successfully.

```sql
SELECT id, transfer_id, slug
FROM files
WHERE expires_at <= ?;
```

## Cutover and recovery

- With traffic stopped and both storage roots backed up, import valid existing transfers using
  the existing access and manifest validators. Preserve mode, UUID, token digest, exact deadline
  and receive marker. For legacy files use [fileExpiryMs](../src/common/upload-retention.ts)
  with the original modification time and pre-migration retention. Do not restart a clock at import.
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

Run `npm run check` when implementing the API and the shared
[DB checks](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#sqlite-wal-recovery) against real temporary
databases. Include a pre-migration link in each mode, same UUID across modes, renewal during
cleanup, replacement at expiry, concurrent uploads, restart with and without a manifest,
interrupted imports, failed unlinks, disk full, lock contention and missing or incompatible
database files. Verify that current clients continue to work unchanged.
