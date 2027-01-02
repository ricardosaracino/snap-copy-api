# Snap Copy API handoffs

[Lifecycle and status definitions](../AGENTS.md#handoff-lifecycle)

Status describes this checkout. Delivery features are unreleased. Confirm deployment separately.

The API supports shared write tokens, rotating sender credentials, download receipts and per-file burn. Versioned gallery snapshots remain proposed.

[Shared proposal](https://github.com/ricardosaracino/snap-copy-proposal) · [Roadmap](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/ROADMAP.md) · [All projects](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/README.md) · [Acceptance tests](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md)

## Current API

The [API reference](../README.md#api-reference) and [OpenAPI contract](../openapi.yaml) describe
the implementation in this checkout. [Swagger UI](../README.md#swagger-ui) serves the interactive
reference at `/docs`. The documents below explain how the API publishes files and recovers
storage. Deploy the current contract across the API, Web, Android and Windows together.

| Handoff                                       | Status      | Outcome                                                                                      | Test |
| --------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------- | ---- |
| [File UUIDs](file-uuids.md)                   | Implemented | Identify each upload by one UUID in both modes and protect replacements from stale requests. | DB   |
| [SQLite WAL](sqlite-wal.md)                   | Implemented | Commit file changes, sender access, claims and receipts in SQLite.                           | DB   |
| [Secure manifest](secure-manifest.md)         | Implemented | Store the client-supplied manifest on the Secure transfer row.                               | DB   |
| [Sender recovery](sender-recovery.md)         | Implemented | Rotate all three sender tokens to restore file management.                                   | RCV  |
| [Transfer receipts](transfer-receipts.md)     | Implemented | Issue a claim on GET and record one receipt per file UUID across retries.                    | TR   |
| [Burn after download](burn-after-download.md) | Implemented | Edit eligible files atomically and revoke protected files on confirmation.                   | BA   |

## Proposed extensions

[Reverse Copy](../README.md#reverse-copy) currently uses one shared write token. The
[WebSocket gateway](../README.md#receive-events) accepts single-use tickets for receive, listing and receipt events.
Receiver approval and subscriptions for other resources remain proposals.

| Handoff                             | Status  | Outcome                                                                          | Test |
| ----------------------------------- | ------- | -------------------------------------------------------------------------------- | ---- |
| [Shared WebSockets](websockets.md)  | Partial | Three scopes share ticket handling and channels. Other scopes are proposed.      | WS   |
| [Reverse Copy](reverse-copy.md)     | Partial | QR senders can change burn and read receipts. Separate approval is proposed.     | RC   |
| [Live gallery](live-gallery.md)     | Partial | File UUIDs, burn settings and events work. A snapshot revision remains proposed. | LG   |
| [Snap Copy Live](snap-copy-live.md) | Planned | Manage approved temporary membership separately from transfer ownership.         | PL   |
| [Snap Request](snap-request.md)     | Planned | Accept append-only contributions while keeping the collection private.           | SR   |

## Verification

Run `npm run check` against disposable storage. The [contract tests](../src/transfer/transfer-routes.spec.ts)
compare controller routes, unique operation IDs and response schemas. The
[documentation tests](../src/swagger.e2e-spec.ts) check the UI assets, proxy paths and exact YAML response. The
[delivery](../src/transfer/delivery.e2e-spec.ts) and [WebSocket](../src/events/events.e2e-spec.ts)
suites cover both modes and the [local traces](../README.md#try-a-standard-transfer) show the
HTTP and event sequences. The test codes above refer to the separate cross-client acceptance tests.

Follow the [project instructions](../AGENTS.md). Update privacy text and release notes when behaviour changes. Keep planned work out of store announcements.
