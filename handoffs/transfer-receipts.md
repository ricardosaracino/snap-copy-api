# Transfer receipts for API

[Project handoffs](README.md) · [Shared feature brief](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/transfer-receipts.md) · [HTTP contract](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/HTTP.md)

Record opt-in delivery evidence without identifying a recipient.

Requires SQLite WAL recovery checks, revision-bound delivery claims and private sender status.

Related handoffs — [SQLite WAL](sqlite-wal.md) · [Shared WebSockets](websockets.md)

## Integration points

Extend transfer policy and read paths around `src/transfer/transfer.controller.ts` and `transfer-reader.ts`. Separate receipt-read authority from the write grant.

## Implementation

1. Bind a short-lived claim to mode, transfer, file revision and stream. Record server completion separately from the client acknowledgement. Reject an early confirmation and allow a bounded retry after final stream completion.
2. Commit one client report using an idempotency key. Publish a private receipt invalidation, return the same result on replay and expire status with the transfer. Never record a recipient profile.

## Acceptance

Cover retries, forged claim scope, missing consent, replacement, browser-only download and disconnect after saving. A reader cannot list receipts.

**Cross-client check [TR](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#scenarios)** — Distinguish save success, download-manager dispatch, failed decryption, interrupted write and duplicate confirmation. Only one verified client acknowledgement counts.
