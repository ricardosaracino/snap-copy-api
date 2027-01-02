# Live gallery for API

[Project handoffs](README.md) · [Shared feature brief](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/live-gallery.md) · [Event protocol](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/WEBSOCKETS.md)

Give every published file a stable revision for live reconciliation.

[Current listings](../README.md#list-and-download-files) expose file UUIDs and a Boolean `burn`
setting per file. [Transfer events](../README.md#receive-events) signal a refresh. Returning the
matching revision in the HTTP snapshot remains proposed.

Related handoffs — [Shared WebSockets](websockets.md)

## Integration points

Inspect `src/common/file-list.ts`, `src/transfer/transfer-reader.ts`, `transfer-manager.ts` and the storage restore path. Same-name replacement assigns a new [file UUID](file-uuids.md).

## Implementation

1. Use the file UUID as the publication identity in snapshots, downloads and preview requests. Preserve the UUID of each unchanged file.
2. Increment the scope revision on publish, replacement, deletion, manifest readiness and expiration. Return the revision from the same consistent view as the listing. Filter expired files before responding.

## Acceptance

Test replacing an equal-length file within one clock tick, removing the final item and interrupted preview generation. A stale file UUID returns `404`.

**Cross-client check [LG](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#scenarios)** — Add, replace and remove files while one is saving. Preserve progress, selection and scroll for unchanged revisions. Rejoin after a missed event.
