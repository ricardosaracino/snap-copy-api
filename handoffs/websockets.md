# Shared WebSockets for API

[Project handoffs](README.md) · [Shared feature brief](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/websockets.md) · [Event protocol](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/WEBSOCKETS.md)

Push reliable invalidations to all clients through one NestJS gateway.

The [current gateway](../src/events/events.gateway.ts) handles [receive events](../README.md#receive-events).
The same gateway delivers public listing and private receipt changes in [both directions](../README.md#sender-recovery-and-receipts). Other scopes remain proposed.

## Integration points

Start with [HTTP and WebSocket setup](../src/configure-http.ts) and the
[transfer module](../src/transfer/transfer.module.ts). The [receive service](../src/transfer/receive.service.ts)
creates the receive channel. [Delivery](../src/transfer/delivery.ts) creates the listing and receipt
channels on first use. Storage has no dependency on the WebSocket transport.

## Implementation

The [ticket controller](../src/events/event-tickets.controller.ts) and
[gateway](../src/events/events.gateway.ts) share [EventTickets](../src/events/event-tickets.ts).
It authorizes one transfer, mode and scope at issuance and rechecks access when the socket
consumes the ticket. A duplicate subscription name or full socket leaves the ticket unused.

The gateway registers each listener before acknowledgement. Each
[EventChannel](../src/events/event-channel.ts) tracks its own revision and coalesces committed
changes outside the transfer queue. Its shared timer rechecks renewed deadlines and caps long
waits. The last unsubscribe or disconnect cancels the timer and any pending notification.
Rotating credentials ends the old receipt subscription without closing other subscriptions
on the same socket. A restart changes the epoch. Reconnect with a fresh ticket and read a new
HTTP snapshot.

## Acceptance

[Gateway tests](../src/events/events.gateway.spec.ts) cover burst coalescing, expiry,
renewal, heartbeat, immediate resubscription and shutdown cleanup.
[Socket tests](../src/events/events.e2e-spec.ts) cover all three kinds on one connection,
single-use tickets, private revocation after rotation, stable revisions on replay, reconnection
and unchanged sender expiry in both modes.

**Cross-client check [WS](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#scenarios)** — Connect two clients, commit an upload, disconnect one client and verify recovery with an HTTP snapshot. Reject a reused ticket and an expired grant.
