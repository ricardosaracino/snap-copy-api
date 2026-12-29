# Burn after download for API

[Project handoffs](README.md) · [Shared feature brief](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/burn-after-download.md) · [HTTP contract](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/HTTP.md)

Make a consumed revision inaccessible before acknowledging deletion.

Depends on SQLite WAL recovery checks, the receipt contract and server-enforced exclusive claims.

Related handoffs — [SQLite WAL](sqlite-wal.md) · [Transfer receipts](transfer-receipts.md)

## Integration points

Use the receipt claim service, the per-transfer operation queue, `transfer-storage.ts` and the existing cleanup path. Add policy data to storage restoration and budget accounting.

## Implementation

1. Protect every original route. Enforce one active claim per revision, deny legacy and unsupported range access and bound lease renewal by file expiry. Do not consume on preview or stream start.
2. Persist a consumed marker and the idempotent result together. Deny new reads immediately. Remove original and previews, retry failed cleanup and reconcile usage without touching a newer revision.

## Acceptance

Restart after the marker is committed but before unlink. Test stale leases, concurrent readers, old routes, empty originals and an expired claim. Fail closed if policy state cannot be read.

**Cross-client check [BA](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#scenarios)** — Race two readers, abort one, confirm a retry and replay the old confirmation after a replacement. Only the confirmed revision becomes unavailable.
