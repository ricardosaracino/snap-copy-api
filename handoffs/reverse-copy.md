# Reverse Copy for API

[Project handoffs](README.md) · [Shared feature brief](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/reverse-copy.md) · [HTTP contract](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/HTTP.md)

Reserve a waiting receiver without handing it the sender grant.

**Proposed workflow.** The [current API](../README.md#reverse-copy) creates the transfer immediately. The receiver and anyone with the private upload code share the same write token. Only [event tickets](../README.md#receive-events) are single-use.

[Receive status](../src/transfer/receive.service.ts) issues a separate receipt token during the
upload window. [Delivery](../src/transfer/delivery.ts) permits burn edits with the writer and
private snapshots with the receipt grant. [Reverse Copy tests](../src/transfer/receive.e2e-spec.ts)
cover both modes, release, confirmation replay and expiry. [Event tests](../src/events/events.e2e-spec.ts)
cover private and public notifications. Separate approval remains proposed.

Related handoffs — [Shared WebSockets](websockets.md)

## Integration points

The [receive service](../src/transfer/receive.service.ts) creates transfers through
`TransferManager.create`. [HTTP tests](../src/transfer/receive.e2e-spec.ts) verify shared
writer access, fixed expiry, stop and claim-free downloads. [Event tests](../src/events/events.e2e-spec.ts)
cover single-use tickets and closure. The following approval steps remain proposed.

## Implementation

1. Reserve a bounded invitation, consume the one-use claim atomically and require receiver approval. Bind grants to role, mode and deadline. Allocate the actual transfer at start.
2. Persist the invitation-to-transfer link. Check write permission during admission and publication, including manifest writes. Close writes on finish or revoke, leave accepted reads available.

## Acceptance

Test abandoned reservations, mode mismatch, an interrupted start response and close racing a large upload. Confirm that no caller can retrieve a lost write token.

**Cross-client check [RC](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#scenarios)** — Receive two phone files on the PC, reject a second claimant and verify the phone alone can write. A closed invitation cannot publish another file.
