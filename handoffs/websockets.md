# Shared WebSockets for API

[Project handoffs](README.md) · [Shared feature brief](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/websockets.md) · [Event protocol](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/WEBSOCKETS.md)

Push reliable invalidations to all clients through one NestJS gateway.

The [current gateway](../src/events/events.gateway.ts) handles [receive events](../README.md#receive-events).
The same gateway delivers public listing and private receipt changes for [sender-created transfers](../README.md#sender-recovery-and-receipts). Other scopes remain proposed.

## Integration points

Start with [HTTP and WebSocket setup](../src/configure-http.ts), the [transfer module](../src/transfer/transfer.module.ts)
and the [receive service](../src/transfer/receive.service.ts). Keep storage independent of socket connections.

## Implementation

The [ticket controller](../src/events/event-tickets.controller.ts) accepts the same event kinds
as the [gateway](../src/events/events.gateway.ts). Each single-use ticket binds one transfer,
mode and scope. The gateway registers listeners before acknowledgement and coalesces updates
outside the transfer queue. Its per-scope timer rechecks a renewed deadline and caps long waits.
A restart changes the epoch. Reconnect with a fresh ticket and read a new HTTP snapshot.

## Acceptance

[Gateway tests](../src/events/events.gateway.spec.ts) cover burst coalescing, expiry,
renewal, heartbeat and listener cleanup. [Socket tests](../src/events/events.e2e-spec.ts)
cover single-use tickets, private revocation after rotation, stable revisions on replay,
reconnection and unchanged sender expiry in both modes.

**Cross-client check [WS](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#scenarios)** — Connect two clients, commit an upload, disconnect one client and verify recovery with an HTTP snapshot. Reject a reused ticket and an expired grant.
