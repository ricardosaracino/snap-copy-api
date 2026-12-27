# Snap Request for API

[Project handoffs](README.md) · [Shared feature brief](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/snap-request.md) · [HTTP contract](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/HTTP.md)

Accept append-only contributions while keeping the collection private.

Requires isolated owner and contributor grants, independent storage limits and owner events.

Related handoffs — [Shared WebSockets](websockets.md)

## Integration points

Add a dedicated request service. Reuse `src/transfer/transfer-limits.ts`, `receive-files.ts` and staging helpers without registering submissions in a public transfer index.

## Implementation

1. Separate owner, invitation and submission grants. Authorize listing, previews, original reads, events, closure and deletion independently. Generate independent object IDs for same-name items.
2. Reserve bytes and counts under the collection lock, enforce shared capacity and type rules, recheck before publication and release failed reservations. Stop in-flight writes after close. Keep owner reads until expiry.

## Acceptance

Deny cross-contributor and direct v2 paths. Test concurrent final-slot claims, forged MIME types, abandoned staging, expired ownership and cleanup on restart. Start with Standard only.

**Cross-client check [SR](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#scenarios)** — Two contributors submit the same filename. Verify neither sees the other, the owner receives both and closing intake prevents further publication.
