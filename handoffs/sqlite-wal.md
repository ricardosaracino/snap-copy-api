# SQLite WAL for Snap Copy transfers

[API handoffs](README.md) · [Secure manifest](secure-manifest.md) · [Storage decision](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/sqlite-wal.md) · [Ops rollout](https://github.com/ricardosaracino/snap-copy-ops/blob/main/handoffs/sqlite-wal.md) · [Roadmap](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/ROADMAP.md#sqlite-wal)

[Schema 4](../src/database/schema.ts) stores metadata for Standard, Secure and Reverse Copy.
Use the [installation instructions](../README.md#local-development) for a new database and
the [storage guide](../README.md#storage-and-cleanup) for paths, quotas and expiry.

## Storage ownership

| Location          | Responsibility                                                                                                                           |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `transfers`       | Internal primary key, unique `(mode, uuid)`, `token_digest`, `expires_at`, `receive_id` or `delivery_json`, and optional `manifest_json` |
| `files`           | Internal ID, transfer foreign key, unique file UUID, filename, original and preview sizes, publication time, fixed expiry and burn flag  |
| `delivery_claims` | Per-file claim digest and read stage, removed with the file                                                                              |
| `receipts`        | Confirmed file UUID, transfer ID, claim digest, timestamp and burn result                                                                |
| Upload roots      | Originals, previews and temporary upload bytes. Retain path validation, separate mode roots and private permissions.                     |
| Process memory    | Active uploads, pending byte reservations, operation queues, receive sessions, sockets and unused tickets                                |

The API stores UTC epoch milliseconds and returns ISO 8601 deadlines. It keeps integer keys
private and never stores raw write tokens, passphrases, unwrapped keys or decrypted Secure
filenames. Treat Standard filenames and all file identifiers as sensitive.

## Database schema

The [schema definition](../src/database/schema.ts) contains the complete table constraints,
foreign keys and indexes. The installation identity pairs the database with its directory.
Transfer UUIDs are unique within a mode. Deleting a transfer cascades to its files, claims and receipts and
removes its [Secure manifest](secure-manifest.md).

## File UUIDs

Each publication gets a [file UUID](file-uuids.md). The provider checks SQLite and other
in-flight publications before storage reserves a path. An occupied original or preview path
causes a retry. Five failed attempts return `503`. The previous file stays readable until
the replacement commits. The worker deletes the previous row by transfer and row ID and
inserts its replacement in the same transaction. A rollback restores the original claims.
Cleanup retries failed removals while charging their bytes.

## Open and verify the database

The [connection](../src/database/connection.ts) verifies the [database path](../src/database/database-path.ts)
and sends work to one [SQLite worker](../src/database/sqlite.worker.ts). Both modes share this
provider. The queue holds up to 64 pending requests. A full queue returns `503`.

The worker requires SQLite 3.51.3 or later. It verifies the installation identity, schema,
automatic checkpoints, integrity and foreign keys. It applies these settings on open.

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
```

## Transfer access and manifest

A successful authenticated operation can [renew sender access](../README.md#transfer-and-file-deadlines).
File or manifest writes and renewal commit together. Streaming, rendering and WebSocket I/O
happen outside database transactions. [Reverse Copy](../README.md#reverse-copy) has a separate
receive deadline. Its marker persists across restarts, while write access and tickets end.

The [delivery transaction](../src/database/sqlite.worker.ts) checks selected UUIDs against one
transfer, its file deadlines, claims and receipts before updating burn flags. The claim index
covers file UUID and stage. A burn confirmation returns the removed original and preview
sizes to storage for accounting. A replay returns only the recorded outcome.

## Files and expiry

The active listing query filters by transfer and expiry, then orders by completion time and
file UUID. The reader checks each original and only its recorded preview variants. It drops
files that expire during these checks. Startup reads all rows, including expired ones.

[Cleanup](../README.md#cleanup-in-both-modes) pages through indexed deadlines. It rechecks each
candidate under the transfer lock and deletes its row only after removing the stored files.
A failed unlink leaves the row for the next sweep.

## Cutover and recovery

Stop the API and start with an empty database directory and empty upload roots. Follow the
[clean installation instructions](../README.md#local-development). Verify schema 4, WAL mode,
empty tables and empty upload roots before accepting uploads. No prior data is imported.

Ordinary restarts preserve current transfers. If publication or deletion was interrupted,
[startup restoration](../src/transfer/transfer-storage.ts) reconciles missing originals,
unindexed files, orphaned previews and abandoned staging before accepting requests.
A deleted transfer must stay inaccessible during cleanup retries.

## Acceptance

For the current API, initialize an empty temporary database and reopen populated storage
twice. Verify that missing or incompatible storage stops startup. Check both transfer
modes, manifest reservations, sender renewals, fixed file deadlines and Reverse Copy
write restrictions across restarts.

Run `npm run check` and the shared
[DB checks](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#sqlite-wal-recovery) against real temporary
databases. Include the same transfer UUID across modes, renewal during
cleanup, replacement at expiry, concurrent uploads, restart with and without a manifest,
interrupted publication, failed unlinks, disk full, lock contention and missing or incompatible
database files. Force a UUID collision and verify an unrelated file survives. Test both sides of a
same-name replacement. Verify that stale reads, deletes and cleanup cannot affect the new file.
