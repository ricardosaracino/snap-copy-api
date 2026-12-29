# Snap Copy API handoffs

[Shared proposal](https://github.com/ricardosaracino/snap-copy-proposal) · [Roadmap](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/ROADMAP.md) · [All projects](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/README.md) · [Acceptance tests](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md)

The original handoffs were based on [main at 7842520](https://github.com/ricardosaracino/snap-copy-api/tree/7842520cb17951885f703a4aec44b7d64fc9dd09). For the current API, see [Reverse Copy](../README.md#reverse-copy), [receive events](../README.md#receive-events) and [OpenAPI](../openapi.yaml). Version 2.1.1 uses one shared write token. Separate grants and receiver approval remain proposals.

NestJS owns grants, validation, limits and event publication. Web, Android and Windows use the same file UUID contract. The initial Paste, Lens, metadata removal, Android Share and Chrome inputs use standard uploads and need no new server-side file type.

| Handoff                                       | Outcome                                                                  | Test |
| --------------------------------------------- | ------------------------------------------------------------------------ | ---- |
| [Shared WebSockets](websockets.md)            | Push reliable invalidations to all clients through one NestJS gateway.   | WS   |
| [Reverse Copy](reverse-copy.md)               | Reserve a waiting receiver without handing it the sender grant.          | RC   |
| [Live gallery](live-gallery.md)               | Give every published file a stable revision for live reconciliation.     | LG   |
| [File UUIDs](file-uuids.md)                   | Identify one upload across file requests, previews and deletion.         | DB   |
| [SQLite WAL](sqlite-wal.md)                   | Persist transfer access, file metadata and expiry.                       | DB   |
| [Secure manifest](secure-manifest.md)         | Store the client-supplied manifest on the Secure transfer row.           | DB   |
| [Transfer receipts](transfer-receipts.md)     | Record opt-in delivery evidence without identifying a recipient.         | TR   |
| [Burn after download](burn-after-download.md) | Make a consumed revision inaccessible before acknowledging deletion.     | BA   |
| [Snap Copy Live](snap-copy-live.md)           | Manage approved temporary membership separately from transfer ownership. | PL   |
| [Snap Request](snap-request.md)               | Accept append-only contributions while keeping the collection private.   | SR   |

## Verification

Keep OpenAPI examples, error codes, validation and the wire fixtures synchronized. Add unit and end-to-end coverage, then run `npm run check` against disposable storage.

Follow the [project instructions](../AGENTS.md). Update privacy text and release notes when behaviour changes. Keep planned work out of store announcements.
