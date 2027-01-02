# Burn after download for API

[Project handoffs](README.md) · [Shared feature brief](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/burn-after-download.md) · [HTTP contract](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/HTTP.md)

Make a consumed revision inaccessible before acknowledging deletion.

Depends on the receipt contract and server-enforced exclusive claims.

Related handoffs — [Transfer receipts](transfer-receipts.md)

[Reverse Copy](reverse-copy.md) uses the same burn and confirmation routes. The scanned writer
can edit eligible files until the receive deadline. Download claims follow file availability.

## Delivery requirements

Burn defaults off. A sender can toggle **Burn all** and individual fire icons. Apply the setting before publication for queued files. Lock changes during a claim. Explain that only a confirmed download removes the server copy. Web confirms after validation, any local decryption and browser dispatch. A later cancelled save can still burn the original. Clients without claim support must decline protected originals.

While confirming, use **Burning** in the pending colour and show burning and burned counts. Retry an uncertain confirmation with the same claim. Once deletion is confirmed, remove the row and preview on both sides. Keep the totals and completion summary even for an empty list. Never delete the saved destination.

## Integration points

See the [delivery routes](../README.md#sender-recovery-and-receipts), [claim handling](../src/transfer/delivery.ts)
and [storage cleanup](../src/transfer/transfer-storage.ts).

## Implementation

1. The upload response and each listing entry include `burn`. Set `X-Snap-Copy-Burn: 1` on
   protected uploads. A policy edit checks every selected UUID before changing any file.
   Missing, expired, already confirmed or claimed files reject the selection with `409`.
2. The original GET reserves a protected file exclusively. Interrupted responses and failed
   renewals release the claim. A completed download needs explicit confirmation or release.
3. Confirmation inserts the receipt and deletes the file row in one transaction. The receipt
   supports retries after deletion. Cleanup uses the removed sizes once for the original and
   its previews. A replacement has its own file UUID and policy.

## Acceptance

Restart after the receipt commits but before unlink. Test replaced files, concurrent readers, interrupted streams, empty originals and file expiry before confirmation. Fail closed if policy state cannot be read.

**Cross-client check [BA](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#scenarios)** — Race two readers, abort one, confirm a retry and replay the old confirmation after a replacement. Only the confirmed revision becomes unavailable.

## Verification

[Delivery integration tests](../src/transfer/delivery.e2e-spec.ts) cover exclusive claims,
stale revisions, failed renewal, empty Standard originals, expiry, restart and replay.
Both modes verify atomic edits, unchanged revisions on retries, preview removal and storage
accounting after a repeated confirmation.
Check the production proxy on disposable storage before release. Never roll back while protected originals remain.
