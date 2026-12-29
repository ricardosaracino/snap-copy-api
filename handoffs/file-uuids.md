# File UUIDs for Snap Copy API

[API handoffs](README.md) · [SQLite WAL](sqlite-wal.md#file-uuids) · [Secure manifest](secure-manifest.md) · [OpenAPI](../openapi.yaml)

## Decision

Use the existing `files.uuid` as the only public file identifier. Remove `slug` entirely
from the database, responses, request paths, validation, tests and examples. Web, Android
and Windows switch together on the existing API prefix. Do not add a compatibility adapter,
accept filename-based requests or return a second identifier.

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
file operations. Preserve transfer links, QR codes, write tokens and receive deadlines.

- Validate a canonical lowercase UUID v4 for each file request. Reject malformed values
  with `400`. Look up the file within the requested mode and transfer. Missing, expired,
  replaced and unrelated files return `404`. Enforce existing authorization on mutations.
- Return the safe Standard display name in `filename`. Keep the Secure encrypted multipart
  name unchanged in `filename` for local decryption of names, originals and previews.
  Keep the manifest and encryption format unchanged.
- Build preview URLs from both UUIDs. Return `null` for unavailable variants. List by
  publication time, oldest first, using the file UUID to break ties.

## Implementation

1. In the [schema](../src/database/schema.ts), keep `files.uuid TEXT NOT NULL UNIQUE`,
   remove the old identifier column and replace its per-transfer constraint with
   `UNIQUE (transfer_id, filename)`. Keep internal integer keys, sizes, indexes and deadlines.
   Increment the [worker](../src/database/sqlite.worker.ts) schema version for a clean
   installation. Reject incompatible storage on startup without modifying it.
2. In the [manager](../src/transfer/transfer-manager.ts), match the exact stored name only
   during publication. Use the existing server-generated UUID for the row, original and
   preview directory. Keep the old file readable until the replacement commits. Never
   overwrite another file on a UUID collision. Clean up only the superseded UUID.
3. Update the [file response](../src/common/file.dto.ts), [listing](../src/common/file-list.ts),
   [preview paths](../src/common/preview-paths.ts), [controller](../src/transfer/transfer.controller.ts),
   [large previews](../src/standard/standard.controller.ts) and [reader](../src/transfer/transfer-reader.ts).
   Share validation across both modes. Never retry a failed UUID lookup by name.
4. Update the [metadata store](../src/transfer/file-metadata.store.ts) and
   [SQLite provider](../src/database/database.service.ts). Recheck the row ID, file UUID
   and deadline under the transfer lock before expiry cleanup.

## Acceptance

Run `npm run check` with disposable storage. Verify both modes and Reverse Copy.

- Upload, list, restart and download. Confirm the same UUID and unchanged bytes throughout.
- Replace an equal-size file under the same name. Confirm only the new UUID is listed and
  old download, preview and delete requests return `404`. Verify a failed replacement keeps
  the original accessible.
- Test invalid IDs, cross-transfer and cross-mode requests, incorrect write tokens, expiry
  during cleanup, UUID collisions and both Standard preview sizes.
- Verify Secure retries preserve the encrypted name and the client can still decrypt
  the original and preview. Test all three updated clients before deploying together.
