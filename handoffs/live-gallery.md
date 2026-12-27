# Live gallery for API

[Project handoffs](README.md) · [Shared feature brief](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/live-gallery.md) · [Event protocol](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/WEBSOCKETS.md)

Give every published file a stable revision for live reconciliation.

Requires versioned snapshots and transfer events.

Related handoffs — [Shared WebSockets](websockets.md)

## Integration points

Inspect `src/common/file-list.ts`, `src/transfer/transfer-reader.ts`, `transfer-manager.ts` and the storage restore path. Same-name replacement currently reuses the slug.

## Implementation

1. Create an opaque revision on successful publication, include it in authorized snapshots and require the expected revision on new download requests. Keep old listing shapes compatible.
2. Increment the scope revision on publish, replacement, deletion, manifest readiness and expiration. Return the revision from the same consistent view as the listing. Filter expired files before responding.

## Acceptance

Test replacing an equal-length file within one clock tick, removing the final item and interrupted preview generation. A stale original request returns 412.

**Cross-client check [LG](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#scenarios)** — Add, replace and remove files while one is saving. Preserve progress, selection and scroll for unchanged revisions. Rejoin after a missed event.
