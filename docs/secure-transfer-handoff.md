# Secure Transfer handoff for Snap Copy API

**Status — proposed contract.** The 1.2.0 metadata change leaves the live endpoints and [OpenAPI operations](../openapi.yaml) unchanged. Implement this plan alongside `snap-copy-web/docs/secure-transfer-handoff.md`. The API stores encrypted bytes. The browser handles passphrases, keys, file names, media types, previews and decryption.

## HTTP contract

Paths below are relative to the configured API base. Nginx strips the public `/api/` prefix before NestJS receives the request. The browser page `/secure/download/:uuid` and the binary API endpoint `/api/secure/download/:uuid/:fileId` serve different purposes.

1. **Create** with `POST /secure`. Accept JSON `{ "uuid": "<random UUID v4>" }` and atomically create a new transfer. Return `201` with `{ uuid, expiresAt, writeToken }`. Reject an existing identifier with `409`. Never return another sender's token.
2. **Upload** with `PUT /secure/upload/:uuid/:fileId`. Stream one opaque `application/octet-stream` object per request. Use a new random UUID v4 for each original or preview. Return `201` on creation. Allow byte-identical retries and reject conflicting replacements with `409`.
3. **Publish** with `PUT /secure/manifest/:uuid`. Accept one bounded binary envelope containing the public decoding header and encrypted file list. Require `If-None-Match: *` for creation and `If-Match` with the last strong ETag for updates. Return the new ETag. Reject stale writes with `412`. Publish a complete file atomically so readers never see partial bytes.
4. **Read** with `GET /secure/manifest/:uuid` and `GET /secure/download/:uuid/:fileId`. Return ciphertext with `application/octet-stream`, `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. Return the current ETag on the manifest. Keep names, file types and thumbnail paths out of response headers. Supply no plaintext listing.
5. **Remove** with `DELETE /secure/upload/:uuid/:fileId` or `DELETE /secure/:uuid`. Return `204` on success. The sender updates the manifest before deleting an object. Whole-transfer deletion must also invalidate the credential and remove staged data.

## Authority and lifetime

- Generate an independent, high-entropy sender credential at creation. Store only its digest and verify it for every PUT and DELETE with a timing-safe comparison. Use `Authorization: Bearer <writeToken>` over HTTPS. Reject invalid or missing credentials before accepting the body. Redact credentials and bodies from logs and errors.
- Anyone with the link can retrieve the encrypted manifest. Possession of the UUID grants no write access. The server never receives a passphrase, passphrase hash or plaintext transfer key. A short PIN is unsuitable as the only encryption secret. Ciphertext sizes, request timing and object counts remain observable.
- Proposed expiry is one deadline per secure transfer, calculated at creation using [uploadRetentionMs](../src/common/upload-retention.ts), which defaults to 60 minutes. Return it as UTC ISO 8601 `expiresAt`. Keep this deadline fixed across uploads and retries. This lets the encrypted manifest and its objects expire together. Preserve the current per-file behaviour for standard uploads.
- Check expiry before serving or mutating data and again before committing staged writes. Return `404` for expired or missing reads, including before the next cleanup sweep. A transfer cannot be revived by a late write.

## Fit the existing NestJS application

Start with a small secure controller and storage service registered through [AppModule](../src/app.module.ts). Reuse [filesystem helpers](../src/common/file-system.ts), the retention configuration and the [existing cleanup schedule](../src/upload/upload-cleanup.service.ts). Extract shared operations when they are actually needed. Keep the current upload, download, thumbnail and support contracts intact.

- Use a dedicated private storage root outside the web root and outside `UPLOAD_DIR`. Validate both resolved roots at startup and reject overlap. Existing standard groups accept arbitrary identifiers, so a reserved group named `secure` would provide inadequate isolation.
- Permit only canonical UUIDs as secure path segments. Keep the manifest, authorization record, staging area and objects in separate paths. Retain existing protections against symbolic links and junctions. Serve regular objects only. Restrict metadata and staging files to the service account.
- Stream to random staging files on the same filesystem, enforce limits while reading, and remove partial files on cancellation or failure. Serialize commits and deletion per transfer. Clean abandoned transfers using their recorded deadline, independent of directory modification time.
- Bypass the current multipart filename handling, media detection, Sharp and FFmpeg. The sender supplies encrypted previews as separate objects. Limit request sizes and creation rates, bound object counts and total storage, and account for encryption overhead on the current 100,000,000-byte maximum original. Verify proxy limits end to end.
- Update [OpenAPI](../openapi.yaml), deployment guidance and privacy documentation with the implementation. Keep the new operations out of the published contract until they exist.

## Acceptance checks

- Exercise creation, upload, conditional publication, read, retry and deletion through the real HTTP stack. Compare downloaded bytes with the submitted ciphertext. Verify no previews are generated and that standard routes cannot list, download, overwrite or delete secure objects.
- Test missing credentials, another transfer's token, invalid IDs, inaccessible control files, stale ETags, interrupted streams, competing writes, deletion during upload and expiry between staging and publication.
- Verify cleanup after restart, fixed deadlines, orphan removal and safe handling of linked directories. Test empty originals, encrypted previews and a maximum-size file behind the proxy. Confirm errors and logs contain no credentials or plaintext metadata.
- Run the repository type checks, lint, unit and end-to-end tests. Complete a browser round trip against the matching Web implementation and recheck standard transfers before enabling the header menu.
