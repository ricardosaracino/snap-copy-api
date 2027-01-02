# Changelog

## Unreleased

### Added

- Enable per-file burn, private status and receipt events on Standard and Secure Reverse Copy transfers. Close sender access with the invitation while allowing outstanding downloads to finish.
- Explore the API in [Swagger UI](README.md#swagger-ui) at `/docs` and download the same OpenAPI contract at `/openapi.yaml`. Interactive requests keep the current server and proxy prefix.

### Improved

- Apply individual burn changes directly and validate batches in one indexed query. Update only changed files. Read sender status and receipt data together.
- Share cleanup for replaced and consumed files. Reuse the previous row ID during replacement and return consumed sizes from the receipt transaction.

### Fixed

- Release a download claim when an authenticated read fails before streaming. Keep confirmed claims replayable and avoid duplicate notifications on retries.
- Respect long and renewed WebSocket deadlines and end subscriptions when a transfer is revoked, even if disk cleanup needs a retry.

### Security

- Require HTTPS for all transfer writes and credentialed reads outside local development. Forward the original HTTPS scheme from the loopback proxy. Plain HTTP requests to protected routes return `403`.

### Breaking Changes

- Return only `files` on public listings. Require a claim on every original GET and a separate `receiptToken` on receive status. Update clients together. The SQLite schema is unchanged by this adjustment.

### Technical Changes

- Require transfer UUID v4, share heartbeat timers across sockets and finalize claims on response finish or disconnect. Test receipt notifications for both upload and removal.

- Bound original and preview streams to the validated size so a fast confirmation can follow the final byte. Allocate listing and receipt channels independently. Remove the unused Mau deployment workflow and disable Scarf install analytics.
- Share single-use WebSocket tickets and per-transfer event channels across receive, listing and receipt subscriptions. Remove global change forwarding and cancel queued notifications when the last listener leaves.
- Give every delivery operation a unique OpenAPI ID and document mode-specific sender snapshots, credentials, limits and response headers.
- Consolidate file ID rejection tests, expand delivery and event coverage, and refresh the [Standard](README.md#try-a-standard-transfer) and [Reverse Copy](README.md#receive-events) examples and screenshots.

## [2.2.0] - Draft

### Added

- Restore full sender access in Standard and Secure Copy until transfer expiry. Redeem a random 32-byte token to rotate the write, receipt and recovery tokens together without extending retention.
- Record client-confirmed downloads by file UUID and publish private receipt and public listing revisions through single-use WebSocket tickets.
- Support per-file burn with exclusive claims. Commit the receipt and revoke original and preview access together before retryable disk cleanup.

### Security

- Use the existing `ws` 8.23.4 dependency for the NestJS WebSocket adapter and remove its older nested copy.

### Breaking Changes

- Issue the claim token on the original download GET and require `burn` on every file response. Keep each claim valid while the file and transfer remain available. Send `X-Snap-Copy-Burn: 1` only for protected files.
- Require the same creation response for both sender routes. Return `writeToken`, `receiptToken` and `recoveryToken` on creation and redemption, accept only `recoveryToken` on the recovery POST and require the subscription kind on event tickets. Use the current contract across all clients.
- Start with empty upload directories and a fresh SQLite database. Use the Git-ignored `./database/snapcopy.db` locally. Set `DATABASE_PATH` to an external absolute path in production. Build the API and run `npm run db:init` once. Schema 4 adds claims, receipts and delivery settings and requires a clean installation with no import from earlier databases or filesystem metadata.

### Technical Changes

- Clarify Git permissions and track each handoff in the [status index](handoffs/README.md).
- Align README navigation and privacy formatting. Add [agent instructions](AGENTS.md#start-here) for API contracts, storage and receive events.
- Update the API version to 2.2.0 in the npm package, lockfile and OpenAPI contract.

## [2.1.2] - Draft

This section covers changes since API 2.0.0 through 2.1.2.

### Added

- Store write token digests, Reverse Copy identifiers, [Secure manifests](handoffs/secure-manifest.md), filenames, file UUIDs, original and preview sizes, and independent access and file deadlines in [SQLite WAL](handoffs/sqlite-wal.md). Keep Secure names encrypted.
- Add Reverse Copy for Standard and Secure transfers. Create a transfer with `POST /receive`, use its write token for QR uploads and stop writes without removing published files. Limit write access to ten minutes or the configured retention period, whichever is shorter.
- Issue single-use tickets for live transfer updates over a shared WebSocket. Forward WebSocket upgrades to `/events` and configure allowed origins before enabling the feature.
- Document proposed API features and their acceptance tests in the [implementation handoffs](handoffs/README.md).
- Expose the active file, file count, transfer size and retention settings at `GET /environment` for both sharing modes. Return only public values and disable caching.
- Include error codes for long filenames, size, file count and storage rejections, busy uploads and active transfer limits.

### Improved

- Query indexed file and transfer deadlines each minute. Deny expired reads immediately, remove originals and previews before deleting their records, and retry failed removals.
- Preserve the previous upload if a replacement fails before publication. Reconcile interrupted uploads and missing files on startup.
- Return the saved file's listing entry from Standard and Secure uploads, including its stored size, fixed expiration and available thumbnail paths. Senders can use the response without requesting a file listing.
- Skip routine directory scans on clean storage. Reconcile storage at startup, remove up to four abandoned staging entries at a time and retry cleanup of unowned data.
- Filter and order active file listings in SQLite. Check only published preview paths and verify expiry again after disk access. Avoid scanning either directory during a listing.
- Write Standard previews directly into a reserved directory before committing the file and roll back both sizes on failure.
- Pass decoded video frames directly to Sharp and share the large preview size between Sharp and FFmpeg.
- Skip preview rendering for uploads stopped during streaming. Share a fixed expiry timer across listeners on the same Reverse Copy transfer.
- Clarify in the [privacy policy](./PRIVACY.md) what transfer links reveal, when files become unavailable, how deletion works and how support messages and diagnostic logs are handled.

### Fixed

- Preserve an existing staging file if another upload cannot create its temporary path. Release the failed upload's storage allowance and clear stale accounting when unowned storage disappears.
- Correct the preview URL lifetime in OpenAPI and the README. Hide unregistered preview files in listings and direct requests.
- Allow successful sender requests to renew access even when the shared upload budget is full.
- Keep file records and block transfer UUID reuse until startup cleanup removes both originals and previews. Recount changed file sizes before releasing storage.
- Validate `UPLOAD_RETENTION_MINUTES` like the other transfer limits. Use positive decimal digits such as `60` in place of hexadecimal or scientific notation.
- Wait for active filesystem operations and both transfer modes to finish before starting the next cleanup sweep, even when a scan fails.
- Release WebSocket heartbeat listeners and timers when clients disconnect.
- Document `code` as an optional top-level field in OpenAPI error responses so generated clients can read upload rejection reasons.
- Refresh Reverse Copy availability when cleanup removes the last original. Reclaim empty, read-only transfers at startup so they stop consuming storage and transfer slots.

### Breaking Changes

- Use each file's [UUID](handoffs/file-uuids.md) from the `uuid` field in uploads and listings for downloads, previews and single-file deletion. A replacement gets a new UUID. Requests for the previous file return `404`. Keep the encrypted name in `filename` for Secure decryption. Deploy compatible Web, Android and Windows clients together with the API.
- Start with empty upload directories and a fresh SQLite database. Use the Git-ignored `./database/snapcopy.db` locally. Set `DATABASE_PATH` to an external absolute path in production. Build the API and run `npm run db:init` once. Schema 3 requires a clean installation with no import from earlier databases or filesystem metadata.

### Security

- Update the Nest CLI override to minimatch 11.0.25 and refresh its locked dependencies to resolve two development dependency audit findings.
- Keep transfer identifiers, filenames and raw filesystem errors out of cleanup logs. Retain recognized system error codes for troubleshooting.

### Technical Changes

- Keep only originals, previews and temporary uploads on disk in the upload roots. Assign each file revision a fresh UUID for the original and its preview directory. Commit file and manifest changes together with the sender renewal.
- Enforce one current file per exact stored name in each transfer. Reserve UUID paths before writing and retry collisions without overwriting other files. Recheck the row ID, file UUID and deadline before expiry cleanup.
- Share one replaceable NestJS transfer and file metadata provider across modes. Run Node's SQLite connection on a worker thread with a bounded queue and return HTTP `503` when metadata is unavailable.
- Share upload staging, path checks and storage accounting across Standard and Secure transfers. Skip active uploads and pending deletions when scanning unowned storage.
- Omit the redundant transfer UUID from file listings and lookups. Fetch only row IDs, file and transfer UUIDs and deadlines during expiry scans. Limit space reclamation during upload to the affected transfer and stop after the last partial batch.
- Reuse the FFmpeg process result during shutdown and validate Mailtrap delivery confirmations before reporting success.
- Share spacing rules between Prettier and Oxlint. Isolate test data between cases and share multipart request helpers, temporary directory cleanup and Reverse Copy setup across the test suites.
- Share image fixtures and file response assertions across test suites. Check OpenAPI components and error codes, storage access during listings and restarts, staging collisions and preview rollback.
- Update the architecture diagram and executable upload and download examples. Refresh both screenshots from local HTTP and WebSocket sessions and separate implemented behavior from proposals in the handoffs.
- Share bounded JSON parsing across receive requests, event tickets and Secure manifests. Reuse transfer modes, routes and token validation across HTTP and WebSocket handlers.
- Apply project formatting to source, configuration and documentation.
- Limit agent work to the API by default. Require explicit permission for each task that involves other repositories or their documentation. Document clean local reinstalls that clear SQLite and both upload directories without migrating temporary transfers.
- Require agents to keep the README architecture diagram and its explanation in sync with the code and verify that the updated diagram renders.
- Require agents to suggest one commit message per repository covering all pending changes, including work from earlier tasks.
- Use concrete NestJS exceptions for upload and transfer limits in both sharing modes.
- Update the API version to 2.1.2 in the npm package, lockfile and OpenAPI contract.

## [2.0.0] - Draft

### Added

- Add [Secure Transfer](./README.md#secure-transfer) for client-encrypted filenames, originals and previews. Recipients enter a transfer key to unlock files locally.
- Support retries using the same encrypted filename and bytes. Accept an identical manifest retry and reject a different key envelope.
- Create transfers at the first upload with `PUT /transfer/:uuid` and `PUT /secure/transfer/:uuid`. Send no request body and receive only `expiresAt` and `writeToken`.
- Delete a whole transfer with the sender token at `DELETE /transfer/:uuid` or `DELETE /secure/transfer/:uuid`.
- Return encrypted filenames, ciphertext sizes, expiry times and preview paths from `GET /secure/download/:uuid`. Fetch the encryption details before listing files in the browser.
- Report the current deadline in `Transfer-Expires-At` for both modes. Check access without renewing it with `HEAD /transfer/:uuid` or `HEAD /secure/transfer/:uuid`. Expose the deadline and server date to browser clients.

### Improved

- Renew access only after a successful sender operation in either mode. Extend access for one hour or the configured retention period if longer. Preserve the current deadline on failed uploads, deletions, manifest requests and reads, or when storage is too full to renew it.
- Start individual file lifetimes at upload completion. Use `UPLOAD_RETENTION_MINUTES` for both sharing modes. Preserve the publication timestamp in the file’s modification time across restarts and leave earlier files’ deadlines unchanged.
- Scan both storage roots in batches of eight entries. Use modification times for cleanup of files and folders, including staged uploads and previews. Check sender access once per expired transfer folder and retain its access record and any manifest until folder removal.
- Restore up to four transfers at a time in either mode. Remove abandoned uploads and expired transfer folders on startup, protect active uploads during cleanup and update storage counts after deletion.
- Read the original and preview group directories at most once each when listing files. Check only matching preview paths, skip large previews in Secure and limit concurrent metadata reads to 64. Check original expiry before opening a preview and again before serving it.
- Reuse single-chunk video frames without copying them and wait for FFmpeg shutdown only when an extraction is running.
- Stream uploads in both modes into staging and reserve storage for each chunk. Stop an original at the smaller of the file and transfer limits. Serialize publication, reads and deletions per transfer while allowing parallel uploads.
- Return HTTP `413` in both modes as soon as the multipart `Content-Length` or incoming bytes exceed the server limit. Allow 64 KiB for framing and count original and preview bytes together. Release staged files and upload slots and discard remaining bytes so browsers can receive the error through a proxy.
- Store both modes under Base64URL-encoded UUIDs with matching `.thumbs` and `.incoming` paths. Remove each secure file and its preview together.
- Store and return nonempty Secure previews unchanged within the transfer and storage budgets. Treat an empty preview as omitted and clear any previous preview on replacement.

### Fixed

- Omit files that expire while checking previews. Recheck transfer access before returning a listing or starting a download. Return `404` for expired originals, previews and single-file deletions in both modes. Let downloads already in progress finish.
- Reclaim expired originals and previews before rejecting an upload at the transfer’s file count or byte limit.
- Reserve space for the Secure manifest in both storage limits at creation. Preserve that space across restarts and failed writes, and count the manifest only once regardless of upload order.
- Keep existing Secure files and previews readable after lowering `MAX_FILE_BYTES`. Apply the new limit to uploads and replacements.
- Allow Secure file replacement and deletion regardless of preview size. Recount storage before removing a file and preview that exceed the recorded transfer total. Hide encrypted originals shorter than 41 bytes from listings, downloads and preview requests.
- Return `404` with `Thumbnail not found` for unavailable previews in either mode. Return `404` for upload routes without a UUID even when a request carries a body.
- Return lowercase UUIDs in Standard preview URLs even when the listing request uses uppercase letters.
- Use the same display name in Standard listings and download attachments. Strip Unix and Windows directory components while preserving the encoded storage token.
- Return `404` if a staged upload disappears during preview generation, timestamp updates or publication. Preserve other storage errors.
- Recheck expired files and orphaned preview folders under the transfer lock before removing them. Refresh usage before checking a waiting replacement against file and storage limits.
- Keep newer previews available when cleanup removes earlier uploads from the same transfer.
- Remove remaining previews in either mode on startup if the process stopped during transfer deletion.
- Stop uploads in either mode when a connection closes before the request ends. Retry failed staging and transfer deletions during cleanup, then release the reserved space exactly once.
- Omit links to missing, empty or hard-linked previews while keeping each valid preview size available.
- Return HTTP 400 for standard filenames longer than 191 UTF-8 bytes. This keeps each Base64URL path component within 255 characters and avoids filesystem errors. Shorten oversized names before uploading.
- Reject invalid TCP ports, retention periods that exceed the date range and line breaks at either end of the configured mail subject during startup.

### Removed

- Remove the redundant direct Vite development dependency. Vitest still supplies Vite through its dependency tree.

### Security

- Require the transfer’s bearer token for uploads and deletions in both modes and for secure manifest publication. Store only its digest and expiry in each group’s private `access.json`. Exclude credentials and request bodies from error messages.
- Isolate secure storage from standard files and the web root. Limit creation rates, concurrent streams, object counts and storage use. Reject links and expired requests before serving or publishing data.
- Skip symbolic links in listings and cleanup. Reject linked files during download, replacement and deletion in both modes, including links detected when opening a file. Replace hard-linked uploads with independent files before upgrading.
- Create Standard preview directories with mode `0700` and preview files with mode `0600` to match Secure.
- Set `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` on all transfer responses in both modes, including early rejections and errors.

### Breaking Changes

- Use `/api/v2` in place of `/api` for the public API. Switch the web build and Nginx configuration together. Direct requests to Nest keep their existing paths.
- Before upgrading, move any linked upload roots to ordinary directories. Startup now rejects symbolic links and junctions in storage paths. Give the service account a private `SECURE_UPLOAD_DIR` outside `UPLOAD_DIR` and the web root.
- Reject overlapping Standard storage and web directories at startup. Before upgrading, ensure `UPLOAD_DIR`, `SECURE_UPLOAD_DIR` and `WEB_ROOT` are separate and none contains another.
- Validate upload content types before authentication in both sharing modes. Standard uploads now return `415` for unsupported media types or content encodings. Send an empty body for reads and deletions.
- Return HTTP 404 for missing transfers and stop serving both modes when sender access expires. Only active transfers can return an empty file list. Standard transfers without valid access records are inaccessible.
- Apply configurable defaults of 100 MB per file plus Secure encryption overhead, 1,000 originals and 1 GiB per transfer. Share 16 concurrent uploads, 10,000 transfer slots and 10 GiB across both storage roots, including previews, metadata and staged data. Rename `SECURE_STORAGE_BYTES` to `MAX_STORAGE_BYTES` before upgrading to preserve a custom budget.
- Replace `DELETE /secure/:uuid` with `DELETE /secure/transfer/:uuid` and read `Transfer-Expires-At` on the manifest. The API no longer accepts the older route or returns `X-Expires-At`.
- Replace `POST /upload`, `POST /secure/upload` and `POST /secure` creation calls with the new PUT routes. Keep the UUID you generated and send the returned token on every subsequent write. Existing standard groups have no sender credential.
- Deploy the API and clients together after active transfers expire. Earlier secure storage and manifest formats are incompatible. Standard previews move from `.thumbnails` to `.thumbs`.
- Accept authorized secure uploads independently of manifest publication. Allow clients to send the JSON manifest alongside the first file and retry either request separately. Validate the v2 parameters and Base64URL fields on write and read. Store only these details in `manifest.json`. Replace object-ID routes with encrypted filenames. Allow 102 MiB per request at the proxy for a full-size file, preview and multipart framing.

### Technical Changes

- Share eight transfer routes in one controller and use one reader for listings, downloads and previews. Keep large previews specific to Standard and manifest operations specific to Secure.
- Reuse transfer paths, storage permissions and upload limits. Validate each filename once, track staged originals and previews separately and account for generated previews once during publication.
- Check the package version, public API prefix and all three controllers against OpenAPI. Compare authentication requirements and status codes for every shared route. Add `yaml` as a development dependency for these tests. Run common sender and rate limit tests against both modes.
- Share upload path, multipart and empty-body checks across both modes. Derive the file count from the allowed fields and use one callback for staging and validation errors. Accept transfer request bodies only for uploads and Secure manifest publication.
- Document configurable limits, upload rejections and the `Retry-After` header in OpenAPI. Include `500` responses for Secure operations, share file errors and download lengths across both modes and use `deleteSecureTransfer` for Secure transfer deletion.
- Move production configuration, Rocky Linux FFmpeg setup, Nginx settings and Droplet deployment checks to [Snap Copy Ops](https://github.com/ricardosaracino/snap-copy-ops). Keep local setup and environment variable definitions with the API.
- Update `AGENTS.md` to keep other projects read-only except for necessary updates to the Snap Copy Ops README. Leave those edits uncommitted and unpushed and flag them for manual review. Answer questions without taking action unless explicitly asked.
- Document server-side validation, shared configuration, consistent HTTP statuses and matching tests for Standard and Secure in `AGENTS.md`.
- Align Prettier and Oxlint on separate lines for empty block braces and consecutive lines for imports, NestJS `@Module` properties and module array entries. Apply the same brace style to Markdown examples.
- Use Zod to format request validation errors. `POST /mail` returns all issues and field paths in a single multiline `message` with HTTP 400.
- Add `npm run check` for formatting, lint, type checking, both test suites and the production build. Run Prettier across all supported project files, including configuration, OpenAPI and the bundled NestJS guides.
- Enable stricter TypeScript checks for class initialization, overrides, index signatures and control flow. Lint shared test helpers alongside the application.
- Share proxy and secure request setup between the server and all HTTP suites. Isolate test storage and mail delivery from local configuration.
- Add an application architecture diagram and runnable Bash and PowerShell transfer examples to the README. Align the API reference, sender permissions, privacy policy, test instructions and fixture guide with the server. Standardize formatting in the bundled NestJS guides.
- Update the API version to 2.0.0 in the npm package, lockfile and OpenAPI contract. List both the local server and the same-origin `/api/v2` proxy in OpenAPI.
- Add `@nestjs/throttler` for creation requests and declare Express directly for bounded JSON parsing. Document the Secure Transfer operations, proxy configuration and retention policy.
- Align [key names](./README.md#key-names) with the web app. Use `userSecret` for the transfer key people enter, `transferKey` for the random key the browser generates, and `writeToken` for the sender credential the API issues.

## [1.0.1] - Draft

### Added

- Upload, list, download, replace, and delete temporary files by group identifier. Downloads preserve the original filename, and uploads expire after 60 minutes by default.
- Check each file's scheduled expiry in the `expiresAt` field returned by `GET /download/:uuid`. Timestamps use ISO 8601 in UTC.
- Get WebP previews of JPEG, PNG, WebP, and GIF uploads in two sizes. File listings include `thumbnailUrl` for previews up to 256 × 256 pixels and `thumbnailLargeUrl` for previews up to 768 × 768 pixels.
- Preview MP4, MOV, and WebM uploads by installing FFmpeg on the server. Set `FFMPEG_PATH` if the executable is outside `PATH`. Uploads still succeed without FFmpeg.
- Send validated support requests through Mailtrap with `POST /mail`. Configure `MAILTRAP_API_TOKEN`, `MAIL_FROM`, and `MAIL_TO` before starting the API.

### Improved

- Read file metadata in batches of up to 64 entries and check only matching preview directories when listing files.
- Generate both preview sizes from a single image stream or video frame. Limit concurrent FFmpeg jobs, queue length, processing time, and output size.
- Stage uploads under random filenames in `.incoming` while preserving existing paths for originals and previews.

### Fixed

- Use file creation time for both list order and expiry, falling back to modification time when creation time is unavailable. Folder cleanup still uses modification time and removes all contents of expired folders.

### Security

- Prevent cleanup from following symbolic links or Windows junctions. Skip the entire sweep if the upload directory or any of its parents is a link.

### Breaking Changes

- Startup now rejects a blank `UPLOAD_DIR`, a filesystem root, the working directory, or any of its parents. Use a dedicated directory such as `./uploads` and keep its path free of symbolic links and junctions so cleanup can run.

### Technical Changes

- Use `file-type` to identify media from uploaded bytes and pin transitive versions of `minimatch`, `inquirer`, and `undici` for the Nest CLI and Mau.
- Add type and formatting checks, extend type-aware linting to scripts, and expand unit and end-to-end coverage for uploads, previews, expiry, cleanup, and mail.
- Update the [OpenAPI contract](./openapi.yaml) and [deployment guide](./README.md#droplet-deployment), and add the [privacy policy](./PRIVACY.md) and [MIT license](./LICENSE).
