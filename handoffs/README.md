# Snap Copy API handoffs

[Shared proposal](https://github.com/ricardosaracino/snap-copy-proposal) · [Roadmap](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/ROADMAP.md) · [All projects](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/README.md) · [Acceptance tests](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md)

## Current API

The [API reference](../README.md#api-reference) and [OpenAPI contract](../openapi.yaml) describe
the running service. The documents below explain how the API publishes files and recovers
storage. Deploy the file UUID contract with compatible Web, Android and Windows clients.

| Handoff                               | Outcome                                                                                      | Test |
| ------------------------------------- | -------------------------------------------------------------------------------------------- | ---- |
| [File UUIDs](file-uuids.md)           | Identify each upload by one UUID in both modes and protect replacements from stale requests. | DB   |
| [SQLite WAL](sqlite-wal.md)           | Use file UUIDs for storage and requests. Persist access and expiry.                          | DB   |
| [Secure manifest](secure-manifest.md) | Store the client-supplied manifest on the Secure transfer row.                               | DB   |

## Proposals

[Reverse Copy](../README.md#reverse-copy) currently uses one shared write token. The
[WebSocket gateway](../README.md#receive-events) accepts single-use tickets for receive events.
Separate grants, receiver approval and subscriptions for other resources remain proposals.
Paste, Lens, metadata removal, Android Share and Chrome inputs can use Standard uploads.

| Handoff                                       | Outcome                                                                  | Test |
| --------------------------------------------- | ------------------------------------------------------------------------ | ---- |
| [Shared WebSockets](websockets.md)            | Push reliable invalidations to all clients through one NestJS gateway.   | WS   |
| [Reverse Copy](reverse-copy.md)               | Reserve a waiting receiver without handing it the sender grant.          | RC   |
| [Live gallery](live-gallery.md)               | Give every published file a stable revision for live reconciliation.     | LG   |
| [Transfer receipts](transfer-receipts.md)     | Record opt-in delivery evidence without identifying a recipient.         | TR   |
| [Burn after download](burn-after-download.md) | Make a consumed revision inaccessible before acknowledging deletion.     | BA   |
| [Snap Copy Live](snap-copy-live.md)           | Manage approved temporary membership separately from transfer ownership. | PL   |
| [Snap Request](snap-request.md)               | Accept append-only contributions while keeping the collection private.   | SR   |

## Verification

Keep OpenAPI examples, error codes, validation and the wire fixtures synchronized. Add unit and end-to-end coverage, then run `npm run check` against disposable storage.

Follow the [project instructions](../AGENTS.md). Update privacy text and release notes when behaviour changes. Keep planned work out of store announcements.
