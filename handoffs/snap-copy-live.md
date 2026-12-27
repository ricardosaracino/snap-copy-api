# Snap Copy Live for API

[Project handoffs](README.md) · [Shared feature brief](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/snap-copy-live.md) · [Event protocol](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/WEBSOCKETS.md)

Manage approved temporary membership separately from transfer ownership.

Reuse the invitation mechanism and authenticated event connection.

Related handoffs — [Shared WebSockets](websockets.md) · [Reverse Copy](reverse-copy.md)

## Integration points

Reuse receive invitation validation and the event ticket service. Keep pair state outside ordinary `TransferManager` read paths.

## Implementation

1. Create, join and approve a pair. Enforce two distinct members, a single-use invitation, mode checks and idle plus absolute deadlines. Compare both approvals against the same pending connection.
2. Accept idempotent offers only for a transfer controlled by the offering member. Deliver the read reference to its peer through a private snapshot. Revoke both subscriptions on unlink.

## Acceptance

Test duplicate join, lost acknowledgement, an unrelated transfer reference, reconnect after expiry and simultaneous opposite offers. Keep old download links governed by transfer retention.

**Cross-client check [PL](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#scenarios)** — Approve two devices once, send in both directions, reconnect one and reject a third device. Ending the session stops new offers.
