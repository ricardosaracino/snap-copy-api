# Shared WebSockets for API

[Project handoffs](README.md) · [Shared feature brief](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/websockets.md) · [Event protocol](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/WEBSOCKETS.md)

Push reliable invalidations to all clients through one NestJS gateway.

The [current gateway](../src/events/events.gateway.ts) handles [receive events](../README.md#receive-events).
This proposal extends that transport to additional scopes and roles.

## Integration points

Start with [HTTP and WebSocket setup](../src/configure-http.ts), the [transfer module](../src/transfer/transfer.module.ts)
and the [receive service](../src/transfer/receive.service.ts). Keep storage independent of socket connections.

## Implementation

1. Define a typed event union and one gateway adapter for native JSON frames. Issue short-lived, single-use tickets by scope and role. Enforce origin checks, deadlines and bounded queues.
2. Publish after committed writes and cleanup. Persist revisions with resources or rotate epochs after restart. Register before acknowledgement. Keep network I/O outside the operation queue.

## Acceptance

Exercise burst coalescing, failed publication, missing subscriptions, revocation during a read and listener cleanup. Confirm a sender read ticket never renews access.

**Cross-client check [WS](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#scenarios)** — Connect two clients, commit an upload, disconnect one client and verify recovery with an HTTP snapshot. Reject a reused ticket and an expired grant.
