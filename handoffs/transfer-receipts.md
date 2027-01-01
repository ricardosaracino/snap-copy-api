# Transfer receipts for API

[Project handoffs](README.md) · [Shared feature brief](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/transfer-receipts.md) · [HTTP contract](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/HTTP.md)

Record opt-in delivery evidence without identifying a recipient.

Requires revision-bound delivery claims and private sender status.

Related handoffs — [Shared WebSockets](websockets.md)

## Delivery requirements

Deliver receipts together with [burn after download](burn-after-download.md) and [sender recovery](sender-recovery.md). Inform recipients before saving. Count each file UUID once after a complete original response and a client report of successful verification, write and close. Never count a preview, browser dispatch, cancellation or failed save. A receipt cannot prove identity or viewing.

Show **Transferred** and a transferred count on the sender. Keep the status grant separate from write access. Use `receipt.changed` for private snapshot refresh and `transfer.changed` for listing refresh. Reconcile on reconnect. Keep only the file UUID, time and burn result after consumption, until transfer expiry.

## Integration points

Extend transfer policy and read paths around `src/transfer/transfer.controller.ts` and `transfer-reader.ts`. Separate receipt-read authority from the write grant.

## Implementation

1. Bind a short-lived claim to mode, transfer, file revision and stream. Record server completion separately from the client acknowledgement. Reject an early confirmation and allow a bounded retry after final stream completion.
2. Commit one client report using an idempotency key. Publish a private receipt invalidation, return the same result on replay and expire status with the transfer. Never record a recipient profile.

## Acceptance

Cover retries, forged claim scope, missing consent, replacement, browser-only download and disconnect after saving. A reader cannot list receipts.

**Cross-client check [TR](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#scenarios)** — Distinguish save success, download-manager dispatch, failed decryption, interrupted write and duplicate confirmation. Only one verified client acknowledgement counts.
