# Burn after download for API

[Project handoffs](README.md) · [Shared feature brief](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/burn-after-download.md) · [HTTP contract](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/HTTP.md)

Make a consumed revision inaccessible before acknowledging deletion.

Depends on the receipt contract and server-enforced exclusive claims.

Related handoffs — [Transfer receipts](transfer-receipts.md)

## Delivery requirements

Burn defaults off. A sender can toggle **Burn all** and individual fire icons. Apply the setting before publication for queued files. Lock changes during a claim. Explain that only a confirmed save removes the server copy. Unsupported clients must decline protected originals.

After saving, use **Burning** in the pending colour and show burning and burned counts. Retry an uncertain confirmation with the same claim. Once deletion is confirmed, remove the row and preview on both sides. Keep the totals and completion summary even for an empty list. Never delete the saved destination.

## Integration points

Use the receipt claim service, the per-transfer operation queue, `transfer-storage.ts` and the existing cleanup path. Add policy data to storage restoration and budget accounting.

## Implementation

1. Protect every original route. Enforce one active claim per revision, deny legacy and unsupported range access and bound lease renewal by file expiry. Do not consume on preview or stream start.
2. Persist a consumed marker and the idempotent result together. Deny new reads immediately. Remove original and previews, retry failed cleanup and reconcile usage without touching a newer revision.

## Acceptance

Restart after the marker is committed but before unlink. Test stale leases, concurrent readers, old routes, empty originals and an expired claim. Fail closed if policy state cannot be read.

**Cross-client check [BA](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#scenarios)** — Race two readers, abort one, confirm a retry and replay the old confirmation after a replacement. Only the confirmed revision becomes unavailable.
