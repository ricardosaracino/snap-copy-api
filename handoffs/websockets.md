# Shared WebSockets for API

[Project handoffs](README.md) · [Shared feature brief](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/websockets.md) · [Event protocol](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/WEBSOCKETS.md)

Push reliable invalidations to all clients through one NestJS gateway.

Implement the shared transport before enabling any live views.

## Integration points

Use `src/main.ts`, `src/transfer/transfer.module.ts`, `transfer-manager.ts` and `src/secure/secure.service.ts` as integration points. Keep storage independent of socket connections.

## Implementation

1. Define a typed event union and one gateway adapter for native JSON frames. Issue short-lived, single-use tickets by scope and role. Enforce origin checks, deadlines and bounded queues.
2. Publish after committed writes and cleanup. Persist revisions with resources or rotate epochs after restart. Register before acknowledgement. Keep network I/O outside the operation queue.

## Acceptance

Exercise burst coalescing, failed publication, missing subscriptions, revocation during a read and listener cleanup. Confirm a sender read ticket never renews access.

**Cross-client check [WS](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#scenarios)** — Connect two clients, commit an upload, disconnect one client and verify recovery with an HTTP snapshot. Reject a reused ticket and an expired grant.
