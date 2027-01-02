# Transfer receipts for API

[Project handoffs](README.md) · [Shared feature brief](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/transfer-receipts.md) · [HTTP contract](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/HTTP.md)

Record confirmed downloads without identifying a recipient.

Requires revision-bound delivery claims and private sender status.

Related handoffs — [Shared WebSockets](websockets.md)

## Delivery requirements

Deliver receipts together with [burn after download](burn-after-download.md) and [sender recovery](sender-recovery.md). Inform recipients before saving. Count each file UUID once after a complete original response and a client confirmation. Web confirms after checking the complete file, decrypting when applicable and dispatching the browser download. Native clients can wait for a successful write and close. Never count previews or failed verification. A receipt cannot prove identity or viewing.

Show **Transferred** and a transferred count on the sender. Keep the status grant separate from write access. Use `receipt.changed` for private snapshot refresh and `transfer.changed` for listing refresh. Reconcile on reconnect. Expose only the file UUID, time and burn result in each receipt. The database also keeps the claim digest for retries.

## Integration points

See the [shared HTTP controller](../src/transfer/transfer.controller.ts), the
[reader](../src/transfer/transfer-reader.ts) and [sender status](../README.md#sender-recovery-and-receipts).

## Implementation

1. Each full original GET in either direction returns `X-Snap-Copy-Claim`. The server
   allows eight pending downloads for an ordinary file and one for a protected file.
   Previews never issue a claim.
2. Only fully sent downloads can be released or confirmed. Retry confirmation with the
   same token. Confirming again leaves the original timestamp, result and revisions unchanged.
3. Only the receipt token reads private status. A first confirmation updates the receipt
   revision. Burn also updates the public listing. [Events](websockets.md) carry no receipt data.

## Acceptance

Cover retries, forged claim scope, missing consent, replacement, browser-only download and disconnect after saving. A reader cannot list receipts.

**Cross-client check [TR](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#scenarios)** — Distinguish save success, download-manager dispatch, failed decryption, interrupted write and duplicate confirmation. Count one confirmation per file UUID.

## Verification

The [contract tests](../src/transfer/transfer-routes.spec.ts) keep the public listing limited to `files`. Only the private status response includes a receipt array.

[Delivery](../src/transfer/delivery.ts) checks stream completion before recording a report.
[Delivery integration tests](../src/transfer/delivery.e2e-spec.ts) exercise premature acknowledgement, retry, replay, repeated downloads
and private status in both modes. [Event tests](../src/events/events.e2e-spec.ts) verify
ticket scope, rotation and reconnection. Before release, check these flows
through the deployment proxy. Later cancellation of a browser save cannot undo a confirmation.
