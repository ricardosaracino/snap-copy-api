# Snap Copy API handoffs

[Lifecycle and status definitions](../AGENTS.md#handoff-lifecycle)

Status describes the linked scope on `main`. Confirm deployment or store availability separately.

The API implements the shared write token, receive tickets and file UUIDs. Independent grants, broader subscriptions and versioned gallery snapshots remain proposed.

[Shared proposal](https://github.com/ricardosaracino/snap-copy-proposal) · [Roadmap](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/ROADMAP.md) · [All projects](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/README.md) · [Acceptance tests](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md)

## Current API

The [API reference](../README.md#api-reference) and [OpenAPI contract](../openapi.yaml) describe
the running service. The documents below explain how the API publishes files and recovers
storage. Deploy the file UUID contract with compatible Web, Android and Windows clients.

| Handoff                               | Status      | Outcome                                                                                      | Test |
| ------------------------------------- | ----------- | -------------------------------------------------------------------------------------------- | ---- |
| [File UUIDs](file-uuids.md)           | Implemented | Identify each upload by one UUID in both modes and protect replacements from stale requests. | DB   |
| [SQLite WAL](sqlite-wal.md)           | Implemented | Use file UUIDs for storage and requests. Persist access and expiry.                          | DB   |
| [Secure manifest](secure-manifest.md) | Implemented | Store the client-supplied manifest on the Secure transfer row.                               | DB   |

## Proposed extensions

[Reverse Copy](../README.md#reverse-copy) currently uses one shared write token. The
[WebSocket gateway](../README.md#receive-events) accepts single-use tickets for receive events.
Separate grants, receiver approval and subscriptions for other resources remain proposals.
Paste, Lens, metadata removal, Android Share and Chrome inputs can use Standard uploads.

| Handoff                                       | Status  | Outcome                                                                  | Test |
| --------------------------------------------- | ------- | ------------------------------------------------------------------------ | ---- |
| [Shared WebSockets](websockets.md)            | Partial | Push reliable invalidations to all clients through one NestJS gateway.   | WS   |
| [Reverse Copy](reverse-copy.md)               | Partial | Reserve a waiting receiver without handing it the sender grant.          | RC   |
| [Live gallery](live-gallery.md)               | Partial | Give every published file a stable revision for live reconciliation.     | LG   |
| [Sender recovery](sender-recovery.md)         | Planned | Recover private sender status with a one-time code.                      | RCV  |
| [Transfer receipts](transfer-receipts.md)     | Planned | Record opt-in delivery evidence without identifying a recipient.         | TR   |
| [Burn after download](burn-after-download.md) | Planned | Make a consumed revision inaccessible before acknowledging deletion.     | BA   |
| [Snap Copy Live](snap-copy-live.md)           | Planned | Manage approved temporary membership separately from transfer ownership. | PL   |
| [Snap Request](snap-request.md)               | Planned | Accept append-only contributions while keeping the collection private.   | SR   |

## Verification

Keep OpenAPI examples, error codes, validation and the wire fixtures synchronized. Add unit and end-to-end coverage, then run `npm run check` against disposable storage.

Follow the [project instructions](../AGENTS.md). Update privacy text and release notes when behaviour changes. Keep planned work out of store announcements.
