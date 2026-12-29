# SQLite WAL for the Snap Copy API

[API handoffs](README.md) · [Storage decision](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/sqlite-wal.md) · [Ops handoff](https://github.com/ricardosaracino/snap-copy-ops/blob/main/handoffs/sqlite-wal.md) · [Roadmap](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/ROADMAP.md#sqlite-wal)

**Implementation status for API 2.1.1** — [File storage and cleanup](../README.md#storage-and-cleanup)
use SQLite WAL for transfer access, Reverse Copy identifiers, compact Secure manifests, file slugs,
original and preview sizes and expiry. Only originals, thumbnails and staged uploads use the upload
roots. [Schema 2](../src/database/schema.ts) requires a clean installation. Local development uses
`./database/snapcopy.db` and production keeps the database outside the application. Use
[the installation instructions](../README.md#local-development) for the current version.
The remaining sections describe future work for receipts and burn after download.

**Proposed prerequisite for [transfer receipts](transfer-receipts.md) and [burn after download](burn-after-download.md).** Build the storage layer first. Keep both features disabled until their own API and client checks pass.

The invariant is simple. Once the server acknowledges a burn, no restart, replacement or cleanup failure can make that file revision readable again.

## Start from the current API

- Preserve the [v2.1 transfer flow](../README.md#reverse-copy), existing HTTP response shapes, Standard and Secure routes, and sender permissions. A restart still ends Reverse Copy writes, restores published files as read-only and drops unused event tickets.
- Keep originals, previews and staging on local disk. Keep SQLite authoritative for sender access, manifests and deadlines. Preserve the encryption format and keep ordinary transfers separate from protected files.
- Reuse the shared NestJS persistence provider for both modes. Keep a single API process. Reuse [path checks](../src/transfer/transfer-paths.ts), [operation ordering](../src/transfer/transfer-manager.ts), [read authorization](../src/transfer/transfer-reader.ts), [restoration](../src/transfer/transfer-storage.ts) and [cleanup](../src/cleanup.service.ts). Keep SQL out of controllers.

## 1. Open the database before serving traffic

1. Validate the server-only `DATABASE_PATH`. Production uses `/var/lib/snapcopy/v2/database/snapcopy.db` on local storage. Require a private, writable parent outside the application, web and both upload roots. Reject directory overlap, unsafe links or an unexpected file. Never expose the setting in `GET /environment`.
2. Choose one supported Node binding for all deployments and tests. Check the embedded engine with `SELECT sqlite_version()`. Require the [WAL-reset fix](https://sqlite.org/wal.html) in 3.51.3 or later, or a verified patched build. Report the engine and schema version privately at startup. A separate CLI version is insufficient.
3. Allow creation only through an explicit first-install path on a verified new volume. Record the database identity outside replaceable builds. On normal opens require the expected existing file and identity. Missing state, a newer schema, failed migration or unavailable WAL keeps the API unready. Do not silently create an empty replacement.
4. Set WAL outside a transaction. Apply the connection settings below on every open, before migration or use. Read each setting back and reject mismatches. Keep automatic checkpoints enabled initially.
5. Install the schema and its version in the same transaction under a single writer. Reconcile database and disk state before accepting requests. Close the connection after in-flight work drains on shutdown.

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
```

Five seconds is an initial lock wait limit. Keep synchronous database waits off the NestJS request thread, for example by owning a synchronous connection in a dedicated worker. Bound the queue and report overload explicitly. Never hold a transaction open while streaming bytes, writing previews, awaiting a client or dispatching a socket event.

## 2. Define the minimum durable state

| Proposed record  | Identity and constraints                                                                         | Retention                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| Transfer policy  | Unique mode and transfer UUID, immutable policy flags, receipt-reader grant digest               | Until transfer expiry or explicit deletion, subject to cleanup safety |
| File revision    | Fresh immutable revision ID, transfer reference, opaque object reference, fixed expiry and state | While readable or awaiting safe disposal                              |
| Download claim   | Revision, claim ID, confirmation-token digest, stream state and lease deadline                   | Until release, confirmation or timeout                                |
| Receipt          | Unique claim and request identity, revision, confirmed time and stored response                  | Until the sender's result deadline                                    |
| Pending disposal | Unique revision, opaque cleanup target and retry state                                           | Until originals and all preview variants are gone                     |

Add foreign keys, uniqueness for a single active burn claim per revision and indexes for expiry and pending cleanup. Store UTC deadlines consistently. Use an explicit state change to retire an expired claim before inserting its replacement in the same transaction. Keep raw tokens, keys, plaintext names, clipboard content, personal identifiers and file bytes out of the database and logs.

A receive-session event counter can reset. Never use it, the filename, the slug, size or timestamp as a file revision. A replacement must get a different immutable identity even if the displayed name and bytes are identical.

## 3. Make disk and database recovery explicit

SQLite cannot commit a filesystem rename. Record an intent before publishing an opted-in file. Keep its bytes in a private, revision-specific location that ordinary v2 directory scans cannot serve. Mark it available only after the bytes and previews are ready. Bind the protected transfer to durable on-disk policy identification before making any bytes visible. Missing or conflicting policy state must deny access.

On startup, resolve incomplete publications, reclaim abandoned staging, retire expired leases and retry pending disposal. Preserve existing budget accounting for originals, previews and failed removals. Never rebuild protected availability by listing the filesystem alone.

## 4. Enforce delivery transitions

| Operation            | Required behaviour                                                                                                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claim                | Inside a short write transaction, check policy, permission, current revision and expiry. Grant one exclusive live lease for burn. A competing client gets a retryable busy result.                                                    |
| Read                 | Gate every original route including direct, legacy and range paths. Authorize under the same per-transfer order as mutation. A preview, listing or HEAD never consumes a claim.                                                       |
| Cancel or disconnect | Release the claim or let it expire within the file deadline. A server stream ending alone cannot confirm a save.                                                                                                                      |
| Confirm              | Validate the matching token, claim, completed stream, revision and client acknowledgement. Commit the receipt, idempotent response and, for burn, the consumed state and disposal request together. Return success only after commit. |
| Retry or replace     | Replaying a confirmed request returns the stored result. A stale unconfirmed claim cannot affect a replacement. A failed write must never report success.                                                                             |
| Notify and remove    | Publish a scoped change after commit. For burn only, block listing, preview and original access immediately. Remove only the consumed revision's files. Retry failures through the existing minute sweep.                             |

Retain the consumption guard until no affected bytes can be served, even if the last receipt expires. After expiry keep only the minimum cleanup state. Sender status queries and socket activity cannot renew the file deadline. Reconcile during startup even when notifications were lost.

## Acceptance and handoff

Use real temporary on-disk databases with independent connections and synthetic Standard and Secure transfers. Run `npm run check` when implementing the change. Record the engine, migration version and results for [case DB](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#sqlite-wal-recovery).

- Bootstrap an empty database, reopen populated storage twice and reject an unsupported schema. Verify a missing database cannot become a fresh empty deployment.
- Race two readers. Interrupt before commit, after commit before the HTTP reply and after commit before file removal. Before commit, expect no success or consumption. After commit, verify the same confirmation response, one receipt and no reopened read path for a burn.
- Replace a same-name file before a stale confirmation. Verify the new original and its previews survive deferred cleanup. Cover failed decryption, expired claims, disk full, read-only storage and lock contention.
- Exercise ordinary transfers across restarts, including Secure manifests, deadlines, storage limits and Reverse Copy restart behaviour. Confirm that no new public settings leak.
- Deliver installation instructions, runtime checks, failure signals and a tested recovery procedure to Ops before enabling receipts. Implement burn only after receipt verification passes.

[SQLite WAL](https://sqlite.org/wal.html) · [Connection settings](https://sqlite.org/pragma.html) · [Transactions](https://sqlite.org/lang_transaction.html)
