# File UUIDs for Snap Copy API

[API handoffs](README.md) · [SQLite WAL](sqlite-wal.md#file-uuids) · [Secure manifest](secure-manifest.md) · [OpenAPI](../openapi.yaml)

## Decision

`files.uuid` is the public file identifier in SQLite, HTTP responses and request paths.
The API accepts canonical lowercase UUIDs v4. Deploy compatible Web, Android and Windows
clients together on the existing API prefix.

A transfer UUID identifies the shared collection. A file UUID identifies one successful
upload. Replacing `report.pdf` gives it a new file UUID. A delayed delete for the previous
upload must return `404` and leave the replacement intact.

## HTTP contract

Keep the transfer UUID on upload and list requests. Return the same complete file object
from a successful upload and the corresponding entry in `files` in the listing.

```json
{
  "uuid": "84151d7a-37e0-47f3-8d51-3e9307236049",
  "filename": "report.pdf",
  "burn": false,
  "size": 1048576,
  "expiresAt": "2026-12-29T15:00:00.000Z",
  "thumbnailUrl": null,
  "thumbnailLargeUrl": null
}
```

| Operation       | Standard route                         |
| --------------- | -------------------------------------- |
| Upload          | `POST /upload/:uuid`                   |
| List            | `GET /download/:uuid`                  |
| Download        | `GET /download/:uuid/:fileUuid`        |
| Preview         | `GET /thumbnail/:uuid/:fileUuid`       |
| Large preview   | `GET /thumbnail/large/:uuid/:fileUuid` |
| Delete one file | `DELETE /upload/:uuid/:fileUuid`       |

Here `:uuid` is the transfer UUID and `:fileUuid` is the returned file object's `uuid`.
Apply the same rules under `/secure` except for large previews. Reverse Copy uses the same
file operations. Listings include `receipts: true` for sender-created transfers and
`receipts: false` for Reverse Copy. Only sender-created originals issue
[download claims](transfer-receipts.md). Each replacement gets its own burn setting.

- Validate a canonical lowercase UUID v4 for each file request. Reject malformed values
  with `400`. Look up the file within the requested mode and transfer. Missing, expired,
  replaced and unrelated files return `404`. Enforce existing authorization on mutations.
- Return the safe Standard display name in `filename`. Keep the Secure encrypted multipart
  name unchanged in `filename` for local decryption of names, originals and previews.
  Keep the manifest and encryption format unchanged.
- Build preview URLs from both UUIDs. Return `null` for unavailable variants. List by
  publication time, oldest first, using the file UUID to break ties.

## Implementation

[The schema](../src/database/schema.ts) enforces a globally unique file UUID and one row
per exact `(transfer_id, filename)`. The [manager](../src/transfer/transfer-manager.ts)
uses the stored name to find a replacement. [Storage](../src/transfer/transfer-storage.ts)
reserves a fresh UUID before the manager publishes the original and any previews. A failed
write leaves the previous row, claims and files available. A successful replacement
invalidates claims on the old file and keeps earlier receipts under the old UUID.

The [reader](../src/transfer/transfer-reader.ts) scopes UUID lookups to one transfer and
mode. [Listings](../src/common/file-list.ts) and uploads share the same response builder.
Expiry cleanup checks the row ID, file UUID and deadline again under the transfer lock.
See [SQLite recovery](sqlite-wal.md#cutover-and-recovery) for interrupted operations.

## Acceptance

[Shared route tests](../src/transfer/transfer.e2e-spec.ts) exercise both modes, including
malformed IDs, cross-transfer access and rollback. [Reverse Copy tests](../src/transfer/receive.e2e-spec.ts)
verify the same file identifiers without claims. Run `npm run check` with disposable storage.

- Upload, list, restart and download. Confirm the same UUID and unchanged bytes throughout.
- Replace an equal-size file under the same name. Confirm only the new UUID is listed and
  old download, preview and delete requests return `404`. Verify a failed replacement keeps
  the original accessible.
- Test invalid IDs, cross-transfer and cross-mode requests, incorrect write tokens, expiry
  during cleanup, UUID collisions and both Standard preview sizes.
- Verify Secure retries preserve the encrypted name and the client can still decrypt
  the original and preview. Test all three updated clients before deploying together.
