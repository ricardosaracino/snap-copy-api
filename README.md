# Snap Copy API

[Live Snap Copy demo](https://snapcopy.cc/) · [Architecture](#architecture) · [Local development](#local-development) · [OpenAPI contract](./openapi.yaml) · [API reference](#api-reference) · [Reverse Copy](#reverse-copy) · [Secure Transfer](#secure-transfer) · [Storage and cleanup](#storage-and-cleanup) · [Development commands](#development-commands) · [Deployment](#droplet-deployment) · [Privacy Policy](#privacy-policy) · [License](#license)

Snap Copy API 2.1.0 is a NestJS 12 service for temporary file sharing. Send files by link or start [Reverse Copy](#reverse-copy) to receive uploads from another device. The API stores files on local disk, generates Standard previews with Sharp and optional FFmpeg, and sends support requests through Mailtrap. Each file expires 60 minutes after upload by default. Sender access has a separate deadline.

**Anyone with the write token can add, replace or delete files while writes are open.** Anyone with a standard link can read the files. [Secure Transfer](#secure-transfer) also requires a transfer key to decrypt names and contents locally. Review [cleanup behavior](#storage-and-cleanup) before storing files.

## Architecture

`StandardController` and `SecureController` inherit their shared routes from [`TransferController`](./src/transfer/transfer.controller.ts).
Standard adds a route for large previews. Dashed arrows show Secure manifest operations.
The diagram uses the paths Nest receives after the proxy removes `/api/v2`.

```mermaid
flowchart TD
  EventTicketsController -->|POST /event-tickets| EventsGateway
  EventsAdapter -->|WebSocket /events| EventsGateway
  EventsGateway <-->|Access and revisions| ReceiveService
  ReceiveController -->|/receive and /receive/:uuid| ReceiveService
  ReceiveService -->|Select mode| TransferService
  EnvironmentController --> TransferService
  CleanupService --> TransferService
  StandardController -->|extends| shared["TransferController (abstract)"]
  SecureController -->|extends| shared
  SecureController -.->|Manifests| SecureService
  MailController --> MailService
  TransferService --> TransferLimits
  TransferService -->|Creates| TransferStorage
  TransferService -->|Creates per mode| TransferManager
  ReceiveService -->|Create, check and stop| TransferManager
  shared --> TransferManager
  SecureService -.-> TransferManager
  TransferManager --> TransferStorage
  TransferManager --> TransferReader
  TransferManager --> StagedUpload
  TransferManager -->|Saved file| item["fileResponse"]
  TransferReader -->|Listed files| item
  TransferManager -->|Standard previews| ThumbnailService
  TransferStorage --> TransferLimits
  TransferLimits --> StorageBudget
  ThumbnailService --> VideoFrameService
```

[`TransferService`](./src/transfer/transfer.service.ts) creates a `TransferManager` and a `TransferStorage` for each mode.
Both modes share one [`TransferLimits`](./src/transfer/transfer-limits.ts) instance that tracks active transfers,
concurrent uploads and the storage budget. [`EnvironmentController`](./src/transfer/environment.controller.ts)
reads the [public settings](#public-environment) from that instance.
[`CleanupService`](./src/cleanup.service.ts) calls `cleanup()` on both managers every minute.

For [Reverse Copy](#reverse-copy), [`ReceiveController`](./src/transfer/receive.controller.ts)
uses [`ReceiveService`](./src/transfer/receive.service.ts) to create a Standard or Secure
transfer and return its UUID and write token. The selected manager serializes **Stop receiving**
with publication. It checks access before accepting an upload, before processing staged files
and again at publication.

[`EventsGateway`](./src/events/events.gateway.ts) asks `ReceiveService` to authorize each
single-use ticket. In the other direction, the service reports changes to the gateway.
The gateway groups notifications by transfer and shares one expiry timer across its listeners.
It sends revisions over a [shared WebSocket](#receive-events) outside the transfer lock.

Both upload handlers return the saved file's metadata. The manager builds that response
during publication without listing the transfer. The reader uses the same
[`fileResponse`](./src/common/file-list.ts) helper for each file in a recipient's listing.

## Local development

Use npm with Node.js `^22.22.3 || ^24.15.0 || >=26.0.0` to match the locked build tools. In Windows PowerShell, use `npm.cmd` if script execution is blocked and `curl.exe` for the curl examples.

Install the locked dependencies from the repository root.

```bash
npm ci
```

If you don't have a `.env` file, copy [.env.example](./.env.example) to `.env`. The example values are sufficient to try file operations locally. Set real [Mailtrap credentials](#configuration) before sending support email.

Start the development server.

```bash
npm run start:dev
```

### Try a Standard transfer

In a second terminal at the repository root, create a disposable transfer, upload `LICENSE`, download the file as a recipient, then delete the transfer. Run one of the following examples. Both use a fresh UUID and keep `writeToken` out of the output.

**Bash**

```bash
(
  set -euo pipefail
  api=http://localhost:3000
  uuid=$(node -p 'crypto.randomUUID()')
  token=$(curl -fsS -X PUT "$api/transfer/$uuid" |
    node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).writeToken')
  file=$(curl -fsS -H "Authorization: Bearer $token" -F "file=@LICENSE" "$api/upload/$uuid")
  printf '%s\n' "$file"
  slug=$(node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).slug' <<< "$file")
  curl -fsS "$api/download/$uuid/$slug" | cmp - LICENSE
  curl -fsS -X DELETE -H "Authorization: Bearer $token" "$api/transfer/$uuid"
)
```

**PowerShell**

```powershell
& {
  $ErrorActionPreference = 'Stop'
  $api = 'http://localhost:3000'
  $uuid = [guid]::NewGuid()
  $grant = Invoke-RestMethod -Method Put -Uri "$api/transfer/$uuid"
  $auth = "Bearer $($grant.writeToken)"
  $file = curl.exe -fsS -H "Authorization: $auth" -F "file=@LICENSE" "$api/upload/$uuid" | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0) { throw 'Upload failed' }
  $file
  curl.exe -fsS "$api/download/$uuid/$($file.slug)"
  if ($LASTEXITCODE -ne 0) { throw 'Download failed' }
  Invoke-RestMethod -Method Delete -Uri "$api/transfer/$uuid" -Headers @{ Authorization = $auth }
}
```

The upload response should identify `LICENSE` with `slug` set to `TElDRU5TRQ`. Bash compares the download with the original. PowerShell prints the license text. Deleting the transfer returns HTTP `204` with no body.

This local API trace includes a recipient listing to verify that it matches the upload response.
The UUID and timestamps change on every run. The trace omits authorization headers.

![Standard upload of LICENSE, its listing and download, followed by a successful transfer deletion](./docs/screenshots/standard-upload.png)

## Configuration

The app loads settings through `@nestjs/config`. Values from the process environment override those in `.env`. Restart the app after changing settings.

| Variable                   | Default                     | Purpose                                                                                                           |
| -------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `PORT`                     | `3000`                      | Decimal TCP port from 0 to 65535. Use 0 to let the operating system choose a port.                                |
| `EVENT_ORIGINS`            | Depends on `NODE_ENV`       | Comma-separated browser origins allowed to connect. See [Receive events](#receive-events).                        |
| `UPLOAD_DIR`               | `./uploads`                 | Dedicated storage folder, absolute or relative to the app's working directory.                                    |
| `SECURE_UPLOAD_DIR`        | `./secure-uploads`          | Private directory for secure transfers, separate from standard uploads and the web root.                          |
| `MAX_FILE_BYTES`           | `100000000`                 | Maximum original bytes per file. Secure allows additional encryption overhead.                                    |
| `MAX_FILES_PER_TRANSFER`   | `1000`                      | Maximum originals per transfer. Replacing a file keeps its slot.                                                  |
| `MAX_TRANSFER_BYTES`       | `1073741824`                | Maximum bytes per transfer including previews and the Secure manifest (1 GiB).                                    |
| `MAX_STORAGE_BYTES`        | `10737418240`               | Combined file bytes under both roots, including staged files and metadata (10 GiB).                               |
| `MAX_CONCURRENT_UPLOADS`   | `16`                        | Simultaneous upload requests across both modes.                                                                   |
| `MAX_ACTIVE_TRANSFERS`     | `10000`                     | Total registered transfers across both modes, including empty transfers.                                          |
| `WEB_ROOT`                 | `./public`                  | Public web directory used for the storage overlap check. Set it to the actual static site directory.              |
| `UPLOAD_RETENTION_MINUTES` | `60`                        | Initial sender lifetime and file retention in minutes. Must be a positive integer.                                |
| `FFMPEG_PATH`              | `ffmpeg`                    | Optional executable name or absolute path for video previews. Missing FFmpeg does not prevent startup or uploads. |
| `MAILTRAP_API_TOKEN`       | Required                    | Nonblank Mailtrap Email Sending API token, without URL encoding.                                                  |
| `MAIL_FROM`                | Required                    | One sender email address on a verified Mailtrap sending domain.                                                   |
| `MAIL_TO`                  | Required                    | One support email address to receive messages.                                                                    |
| `MAIL_SUBJECT`             | `Snap Copy support request` | Subject used for every email. It can't be blank or contain line breaks or NUL characters.                         |

Use positive whole numbers written in decimal digits for all transfer limits, including
`UPLOAD_RETENTION_MINUTES`. For example, set it to `60` for one hour. Startup rejects fractions,
hexadecimal values and scientific notation. Set `MAX_STORAGE_BYTES` to change the shared storage
budget from its default of 10 GiB.

Startup validates the port, mail settings, transfer limits and retention period locally. The retention period must fit a valid expiry date. Mailtrap checks the token when you send a message. Keep `.env` out of version control.

Startup rejects blank storage paths, filesystem roots, the working directory and its parents. Use dedicated directories with no symbolic links or junctions in their paths. `UPLOAD_DIR`, `SECURE_UPLOAD_DIR` and `WEB_ROOT` must be separate. Startup fails if any two are the same or one contains another. The API does not serve static content from either storage directory.

### Optional FFmpeg setup

Install FFmpeg separately to enable MP4, MOV, and WebM previews. On Windows, use a build linked from the [official FFmpeg downloads page](https://ffmpeg.org/download.html). Add its `bin` directory to PATH or set an absolute executable path in `.env`.

```dotenv
FFMPEG_PATH=C:/tools/ffmpeg/bin/ffmpeg.exe
```

For a production installation, see the [Rocky Linux 9 FFmpeg setup](https://github.com/ricardosaracino/snap-copy-ops#rocky-linux-9) in Snap Copy Ops.

## API reference

Use [openapi.yaml](./openapi.yaml) to generate a client or look up request and error schemas. The default base URL is `http://localhost:3000`. The web app uses the same-origin `/api/v2` base URL. Nginx and the development proxy strip that prefix, so `GET /api/v2/download/:uuid` reaches Nest as `GET /download/:uuid`. The API exposes `Transfer-Expires-At` and `Date` through `Access-Control-Expose-Headers` without granting access to additional origins.

### Public environment

The `getEnvironment` operation uses `GET /environment` (public URL `/api/v2/environment`).
It requires no credentials and accepts no body. It returns HTTP 200 with `Cache-Control: no-store`
and exactly four values from the active transfer settings.
For example, the default configuration returns the following JSON.

```json
{
  "maxFileBytes": 100000000,
  "maxFilesPerTransfer": 1000,
  "maxTransferBytes": 1073741824,
  "uploadRetentionMinutes": 60
}
```

Both sharing modes use the same original file size limit before encryption. Clients can use
the settings to explain errors. The API enforces the limits on every request and accounts
for Secure encryption overhead. Never serialize the full process environment, storage paths, credentials,
server capacity or usage in this response.

### Reverse Copy

Both modes use the same receive routes. Replace `standard` with `secure` for Secure Copy.
Send up to 1,024 bytes of uncompressed JSON for creation and event tickets.
Leave the other receive request bodies empty.

1. Call `POST /receive` with `{"mode":"standard"}`. The API creates a transfer immediately and
   returns `201` with `uuid`, `writeToken`, `serverTime` and `expiresAt`. Normal transfer and storage
   limits apply, including the space reserved for a Secure manifest.
2. Display the private Web upload link as a QR code. Use `/send/:uuid#<writeToken>` or
   `/secure/send/:uuid#<writeToken>`. The phone reads the token from the fragment, removes
   the fragment from the address bar and keeps the token in memory.
3. Use `Authorization: Bearer <writeToken>` for status, stop and event ticket requests.
   The phone checks `GET /receive/:uuid?mode=standard` and uploads selected files through the
   usual [upload routes](#upload-validation) with the same token. Skip transfer creation.
   Secure Copy uses the returned UUID for local encryption and publishes its manifest as usual.
4. The receiver checks the same GET endpoint on [live updates](#receive-events) or manual refresh.
   It returns `serverTime`, `expiresAt` and `readable`. When `readable` is true, open or refresh the
   download view. Secure Copy requires both a stored file and a published manifest.
5. Call `DELETE /receive/:uuid?mode=standard` to stop writes. The response contains the final
   `readable` flag. Files already published keep their usual read deadlines.

Keep the QR code private. Anyone who scans it can upload, replace or delete files, delete
the transfer or stop receiving while write access is open. Use a separate download link
to share files. Keep the Secure Copy key separate from both links.

The receive deadline is ten minutes after creation or the configured retention period,
whichever is shorter. Renewing the transfer never extends this deadline. Stopping an empty
transfer with no pending uploads releases its slot immediately. At startup the API uses
`receiveId` in `access.json` to reclaim empty Reverse Copy transfers and restore the others
as read-only. Status, stop and ticket requests return `404` after closure. An expired or missing
transfer returns `404`. For a closed transfer that still exists, omit the bearer token on reads.
Using the closed token for a file operation returns `401`.

### Receive events

Call `POST /event-tickets` with the bearer token and `{"kind":"receive","mode":"standard","id":"<uuid>"}`.
The ticket expires within 30 seconds. Send it once inside a JSON text frame on
`wss://snapcopy.cc/api/v2/events`. Keep credentials out of API URLs, logs and subprotocols.

```json
{ "v": 1, "type": "subscribe", "sub": "intake", "ticket": "<ticket>" }
```

After `subscribed`, check `GET /receive/:uuid?mode=standard` for files already uploaded.
Check again when `receive.changed` announces a newer `rev` for this subscription and `epoch`.
On `scope.ended`, stop listening. Send `unsubscribe` with the same `v` and `sub` and no ticket to
leave early. Reconnecting requires a fresh ticket and another check for files.

In this local trace, the receiver subscribes, checks the transfer after an upload, then
stops receiving. The last response confirms that the file is still available. The WebSocket
rows show the event type, subscription and revision. The ticket is omitted.

![A WebSocket subscription at revision 0, a file change at revision 1 and the end of the receive session at revision 2](./docs/screenshots/receive-events.png)

Use a unique `sub` of 1 to 64 ASCII letters, digits, underscores or hyphens per connection.
The server accepts up to eight subscriptions, 32 frames per second and 4 KiB per text frame.
It closes connections that have no subscriptions for five seconds. Keep one API instance
while tickets and listeners live in memory.

| Error code  | How to recover                                                                |
| ----------- | ----------------------------------------------------------------------------- |
| `BAD_FRAME` | Send a JSON text frame with version 1 and only the fields for that operation. |
| `DENIED`    | Check that the transfer is still open and request a fresh ticket.             |
| `DUPLICATE` | Use a different subscription name or unsubscribe first.                       |
| `CAPACITY`  | Unsubscribe from an unused scope before subscribing again.                    |

Forward WebSocket upgrades from `/api/v2/events` to `/events`. In production use TLS for
Reverse Copy, event tickets and sockets, or terminate TLS at a loopback proxy
that sets `X-Forwarded-Proto: https`. Configure
`EVENT_ORIGINS` as a comma-separated list of exact browser origins. The default allows
`https://snapcopy.cc` and also `http://localhost:4200` outside production. Native clients
without an Origin still require a ticket. The upgrade URL must have no query string or
WebSocket subprotocol. Ticket issuance and subscriptions never renew access.

### Sender permissions

When the first file is ready to upload, create the transfer with `PUT /transfer/:uuid` or `PUT /secure/transfer/:uuid`. Use a fresh UUID in the path and send no body. The API normalizes the UUID to lowercase and returns `201` with `{ expiresAt, writeToken }`. An invalid UUID or a nonempty request body returns `400`. Reusing a UUID in the same mode returns `409` and never reveals its token.

Keep `writeToken` in memory. In both Standard and Secure transfers, send `Authorization: Bearer <writeToken>` on file uploads, manifest publication and deletions. There is no separate `Write-Token` header. For [Reverse Copy](#reverse-copy), use the same `writeToken` returned by `POST /receive`.

Missing or incorrect credentials return `401` for active transfers. Reads need only the download link. Download links and their QR codes exclude `writeToken`. Both modes store the token digest and expiry in `access.json`.

The transfer deadline starts with the configured retention period. Only a successful operation with a valid `writeToken` can renew it. The new deadline is one hour from success, or the configured retention period if longer. This includes authenticated reads, successful file uploads and deletions, and accepted Secure manifest writes. Uploads must finish publication while the transfer is active.

Failed requests, anonymous reads and transfer status checks leave the deadline unchanged. Deleting an entire transfer ends access. If the budget cannot fit a temporary copy of `access.json`, the existing deadline stays in place so senders can still delete files.

### Upload validation

Both modes validate the request body type before authentication. Uploads require `multipart/form-data` without `Content-Encoding`. Other upload types and encoded request bodies return `415`. Once authenticated, a malformed multipart upload or missing file field returns `400`. Transfer creation by `PUT`, reads, status checks and deletions require an empty body.

The API uses the same 1 KiB limit for Reverse Copy creation, event tickets and Secure manifest publication. Send uncompressed `application/json`. Malformed JSON returns `400`, more than 1,024 bytes returns `413` and unsupported media types or compression return `415`.

After authentication, both modes check the whole request's `Content-Length` and count incoming bytes. Standard uses the smaller of the file and transfer limits. Secure uses the transfer limit because the request can include a preview. Both modes cap the payload at the available storage and allow an additional 64 KiB for multipart framing. The API also checks each part, the combined bytes and the staged files before publication. The framing allowance never increases the file or storage limits.

When the API detects an oversized upload, it stops processing the file, releases the upload slot and sends `413`. It discards additional bytes so the connection can deliver the error. A browser may finish sending the request before it reports the status to the app. Handle `413` without an automatic retry.

Transfer creation and uploads can return an optional `code` in the JSON error body. Use it to
explain the rejection or failure. Keep retry decisions based on HTTP status, including when a
proxy or an older API returns no code.

| HTTP | Code                     | Reason                                                    |
| ---- | ------------------------ | --------------------------------------------------------- |
| 400  | `FILENAME_TOO_LONG`      | The stored filename would exceed the supported length.    |
| 413  | `FILE_TOO_LARGE`         | The original exceeds the file allowance.                  |
| 413  | `TRANSFER_TOO_LARGE`     | The transfer cannot fit the upload, previews or manifest. |
| 413  | `FILE_COUNT_EXCEEDED`    | The transfer has no remaining file slots.                 |
| 413  | `STORAGE_FULL`           | The shared storage budget cannot accommodate the write.   |
| 503  | `UPLOAD_LIMIT_REACHED`   | All concurrent upload slots are busy.                     |
| 503  | `TRANSFER_LIMIT_REACHED` | All active transfer slots are in use.                     |

Both modes return `404` for a missing or expired transfer, even before the next cleanup. The API rechecks access after preparing a listing, original or preview. Downloads already streaming can finish. An expired token cannot renew access. All transfer responses in both modes include `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`, including errors.

Upload requests need a transfer UUID. Both `POST /upload` and `POST /secure/upload` return `404` even when the request includes a body. Requests for a missing or empty preview return `404` with `Thumbnail not found` in both modes.

### Transfer and file deadlines

Successful creation, upload, file deletion, manifest, listing, download and preview responses include `Transfer-Expires-At`, the current transfer deadline in ISO 8601 UTC. Whole-transfer deletion leaves no deadline. Each upload response and the corresponding listing entry share the same fixed file deadline in `expiresAt`. Listings omit files that expire while the API checks preview availability. Adding another file extends transfer access without extending earlier files.

At the last known transfer deadline, check `HEAD /transfer/:uuid` or `HEAD /secure/transfer/:uuid` without a token. A `204` reports the current deadline in `Transfer-Expires-At`. A `404` means the transfer is unavailable. These checks never renew access, even if a client includes `writeToken`. They do not list files or require a Secure manifest.

Clients can compare the HTTP `Date` header with the local clock. Recheck after returning to a backgrounded page. A file or preview `404` alone does not mean that the transfer has ended. Keep Secure keys for the remaining files until the transfer ends.

### Transfer limits

By default, each transfer holds up to 1,000 originals and 1 GiB of originals, previews and any Secure manifest. Standard accepts up to 100,000,000 bytes per file. Secure allows the same amount plus a 24-byte header and 17 bytes per 1 MiB chunk. Lowering `MAX_FILE_BYTES` affects new uploads and replacements. Existing files and previews stay readable until expiry.

Both modes stop writing an original when it exceeds the smaller of the file and transfer byte limits. Before rejecting an upload for lack of space or file slots in the transfer, the API checks for expired originals and previews it can reclaim. Exceeding a file, transfer or storage limit returns `413`.

Both modes share 16 upload slots, 10,000 transfer slots and 10 GiB of storage by default. Creating an empty transfer uses a slot until its folder is removed. If all upload or transfer slots are in use, the API returns `503`. Creation allows 30 requests per minute per client address in each mode. Exceeding that rate returns `429` with the wait time in seconds in `Retry-After`.

### Standard transfers and support

| Operation           | Request                            | Success                                   |
| ------------------- | ---------------------------------- | ----------------------------------------- |
| `createTransfer`    | `PUT /transfer/:uuid`              | `201` with `{ expiresAt, writeToken }`.   |
| `checkTransfer`     | `HEAD /transfer/:uuid`             | `204` with `Transfer-Expires-At`.         |
| `uploadFile`        | `POST /upload/:uuid`               | `200` with the saved file's metadata.     |
| `listFiles`         | `GET /download/:uuid`              | `200` with `{ files: [...] }`.            |
| `downloadFile`      | `GET /download/:uuid/:slug`        | `200` with the original file bytes.       |
| `getThumbnail`      | `GET /thumbnail/:uuid/:slug`       | `200` with a WebP image.                  |
| `getLargeThumbnail` | `GET /thumbnail/large/:uuid/:slug` | `200` with a larger WebP image.           |
| `deleteFile`        | `DELETE /upload/:uuid/:slug`       | `204` with no response body.              |
| `deleteTransfer`    | `DELETE /transfer/:uuid`           | `204` after deleting the entire transfer. |
| `sendSupportEmail`  | `POST /mail`                       | `200` with `{ sent: true }`.              |

- Reuse the UUID from creation in each request path. The API encodes it on disk.
- `filename` is the display name, including the extension. Standard listings and download attachments use the last filename component after either `/` or `\`. A name with no usable component, such as `.` or `..`, appears as `download`.
- `slug` is the file identifier returned by uploads and listings. Pass it unchanged when downloading, previewing or deleting a file. In Standard it encodes the original filename as unpadded Base64URL. In Secure it is the encrypted filename supplied by the sender.

A standard filename must fit in **191 UTF-8 bytes**, including the extension. This keeps each encoded path component within 255 characters. Multibyte characters use more than one byte. An oversized name returns `400` and the server discards the staged upload.

Error responses are JSON with `statusCode`, a string `message`, and an `error` label when available. An invalid `slug` returns `400` with `Invalid Base64URL slug`. Missing original files and thumbnails return `404`. If a staged file disappears during media processing or publication, the upload also returns `404`.

### Upload

Send one file in the multipart field named `file`. Let the HTTP client set the multipart boundary. The following examples assume you have a 16 KiB file named `report.pdf`.

```bash
api=http://localhost:3000
uuid=$(node -p 'crypto.randomUUID()')
writeToken=$(curl --fail-with-body -sS -X PUT "$api/transfer/$uuid" |
  node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).writeToken')
curl "$api/upload/$uuid" -H "Authorization: Bearer $writeToken" -F "file=@./report.pdf"
```

```json
{
  "slug": "cmVwb3J0LnBkZg",
  "filename": "report.pdf",
  "size": 16384,
  "expiresAt": "2026-12-15T15:00:00.000Z",
  "thumbnailUrl": null,
  "thumbnailLargeUrl": null
}
```

The response is one `FileResponse`. A recipient's `ListFilesResponse` contains an array of those objects in `files`.
The sender can display the file's expiration immediately without a separate listing request.

Uploading a file with the same name and UUID replaces the original and both previews. The app keeps the file's contents unchanged and accepts empty files too. It returns `200` once the file is saved and thumbnail processing has finished. A multipart request without the `file` field returns `400`.

### List and download files

Recipients can list the available files for the same identifier.

```bash
curl "$api/download/$uuid"
```

```json
{
  "files": [
    {
      "slug": "cmVwb3J0LnBkZg",
      "filename": "report.pdf",
      "size": 16384,
      "expiresAt": "2026-12-15T15:00:00.000Z",
      "thumbnailUrl": null,
      "thumbnailLargeUrl": null
    }
  ]
}
```

Files are listed by upload completion time, oldest first, with `slug` breaking ties. Replacing a file gives the replacement its own completion time and deadline.

`expiresAt` is the upload completion time plus `UPLOAD_RETENTION_MINUTES` (60 minutes by default), in ISO 8601 UTC. At that instant, the API omits the file from new listings and returns `404` for new downloads, previews and single-file deletions, even before [cleanup](#storage-and-cleanup). A failed deletion leaves sender access unchanged. Open downloads can finish.

The list includes only regular files with valid encoded names. An active transfer with no files returns `{ "files": [] }`. Missing, linked or expired transfers return `404`. The server reads the group directory and its preview directory once each, then checks the two known preview paths for each matching original. It runs up to 64 metadata checks at a time. Listing creates no folders or previews.

`size` is the original file's current size in bytes, or `0` for an empty file. The API omits missing and linked originals. Each preview URL is `null` if that variant is missing, empty, linked or a directory. The other variant can still be available.

Pass the file’s `slug` unchanged to download it. The sharing link is enough for read access.

```bash
curl -OJ "$api/download/$uuid/cmVwb3J0LnBkZg"
```

The API streams the file as `application/octet-stream`. The response includes its size in `Content-Length` and the same display name as the listing in `Content-Disposition`, with support for Unicode filenames. You can download each file in a separate request. If the file is missing or the slug points to a link or folder, the API returns `404`.

### Thumbnails

For JPEG, PNG, WebP, and GIF uploads, Sharp generates both WebP previews at quality 80 from one shared input stream. With FFmpeg available, MP4, MOV, and WebM uploads get both previews from a single video frame.

| Client  | File-list field     | Maximum dimensions | Example URL for `photo.png`                                          |
| ------- | ------------------- | ------------------ | -------------------------------------------------------------------- |
| Desktop | `thumbnailUrl`      | 256 by 256 pixels  | `/thumbnail/71910067-a7f1-41bd-a84a-3b9e1ad2a8a7/cGhvdG8ucG5n`       |
| Android | `thumbnailLargeUrl` | 768 by 768 pixels  | `/thumbnail/large/71910067-a7f1-41bd-a84a-3b9e1ad2a8a7/cGhvdG8ucG5n` |

Both sizes preserve aspect ratio and orientation without cropping, padding, or enlargement. An 800 by 400 image produces 256 by 128 and 768 by 384 previews. Animations use the first frame. FFmpeg seeks to one second and tries the first frame if that seek produces no frame. The app detects formats from the uploaded bytes and preserves the original file.

Unsupported or corrupt media still uploads successfully without previews. Video previews are also skipped if FFmpeg is unavailable, its queue is full, or processing exceeds a limit. Each process runs up to two extractions and queues up to twenty in arrival order. A queued extraction can wait ten seconds. Once started, both frame attempts share a ten-second deadline. Frame output is limited to 4 MiB and diagnostic output to 64 KiB. Raw FFmpeg diagnostics stay out of the logs. Storage I/O errors still fail the upload.

Previews are served inline as `image/webp` with `Cache-Control: no-store`. The URLs start with `/thumbnail/` and use lowercase UUIDs even when the request used uppercase letters. Prepend the configured API base path (`/api/v2` for the web proxy) before requesting the preview. The URL stays the same after an overwrite, so fetch it again to show the replacement. Show a file-type icon if the URL is `null` or the preview request fails. Missing originals and previews return JSON `404` responses.

### Delete a file

Send the original UUID and the file's `slug` without a request body.

```bash
curl -X DELETE "$api/upload/$uuid/cmVwb3J0LnBkZg" -H "Authorization: Bearer $writeToken"
```

On success, the API returns `204` and removes the file and both previews. The UUID folder and other files stay in place. To revoke the link and delete everything at once, send the same bearer token to `DELETE /transfer/:uuid`. Single-file deletion returns `404` if the file is missing, has already been deleted, or the slug points to a folder.

### Support email

Send `from`, `subject`, and `body` as strings in a JSON body. All three fields are required. `from` must be a single email address, and `subject` and `body` can't be empty or contain only whitespace. The app trims surrounding whitespace from `from` and `subject`, leaves the body text as-is, and ignores extra properties.

```bash
curl "http://localhost:3000/mail" \
  -H "Content-Type: application/json" \
  --data '{"from":"user@example.com","subject":"Upload issue","body":"My upload failed.\nPlease help."}'
```

PowerShell users can send the same request with `Invoke-RestMethod`.

```powershell
Invoke-RestMethod -Method Post -Uri 'http://localhost:3000/mail' -ContentType 'application/json' -Body (@{
  from = 'user@example.com'
  subject = 'Upload issue'
  body = "My upload failed.`nPlease help."
} | ConvertTo-Json)
```

Every email uses the sender, recipient, and fixed subject from your settings. The `from` address in the request becomes `Reply-To`, and the submitted address and subject appear at the top of the body. The email includes HTML-escaped text and a plain-text version, with the body's whitespace and line breaks preserved.

The app sends through the Mailtrap SDK once and doesn't retry. After Mailtrap accepts the email, the API returns `200` with `{ "sent": true }`. Delivery to the inbox happens afterward.

Invalid input returns `400`. A provider rejection, network failure, timeout, or response that doesn't confirm acceptance returns `502` with `Unable to send support email`. If sending fails, the log contains a generic message and the provider's HTTP status when available. Credentials and submitted content stay out of the logs.

## Secure Transfer

Choose **Secure Copy** in the web app, enter a key or choose **Generate passphrase**, then confirm it. Save the key and send it separately from the link. Recipients open the web page at `/secure/download/:uuid` and enter the key to unlock their files locally. Snap Copy can’t recover the key.

The browser encrypts each filename, original and optional preview before upload. The API saves the encrypted filename exactly as sent.

### Key names

The key entered in the UI is `userSecret`. The browser uses it to derive a `wrappingKey` that protects a random `transferKey`. The browser derives separate `nameKey` and `streamKey` values from that key. Only the wrapped key, format, key derivation parameters, salt and nonce go in `manifest.json`. The API issues a separate `writeToken` for sender permissions. It cannot decrypt files.

### Secure API operations

| Operation                | Request                             | Success                                                      |
| ------------------------ | ----------------------------------- | ------------------------------------------------------------ |
| `createSecureTransfer`   | `PUT /secure/transfer/:uuid`        | `201` with `{ expiresAt, writeToken }`.                      |
| `checkSecureTransfer`    | `HEAD /secure/transfer/:uuid`       | `204` with `Transfer-Expires-At`.                            |
| `publishSecureManifest`  | `PUT /secure/manifest/:uuid`        | `201` for the JSON manifest or `204` for an identical retry. |
| `uploadSecureFile`       | `POST /secure/upload/:uuid`         | `200` with the saved encrypted file's metadata.              |
| `downloadSecureManifest` | `GET /secure/manifest/:uuid`        | `200` with the JSON manifest and `Transfer-Expires-At`.      |
| `listSecureFiles`        | `GET /secure/download/:uuid`        | `200` with `{ files: [...] }` in the standard listing shape. |
| `downloadSecureFile`     | `GET /secure/download/:uuid/:slug`  | `200` with encrypted bytes.                                  |
| `getSecureThumbnail`     | `GET /secure/thumbnail/:uuid/:slug` | `200` with the encrypted preview.                            |
| `deleteSecureFile`       | `DELETE /secure/upload/:uuid/:slug` | `204` after deleting the file and its preview.               |
| `deleteSecureTransfer`   | `DELETE /secure/transfer/:uuid`     | `204` after revoking the token and removing the transfer.    |

The browser prepares the key locally. On the first upload, `PUT /secure/transfer/:uuid` creates the transfer directory and its `access.json` and starts the expiry timer. With the returned token, the browser sends `PUT /secure/manifest/:uuid` and `POST /secure/upload/:uuid` in parallel. Either request can finish first.

Creation reserves space for the compact manifest in both `MAX_TRANSFER_BYTES` and `MAX_STORAGE_BYTES`. If the manifest cannot fit, creation returns `413`. The API restores the reservation after a restart and keeps it through failed publication attempts. A successful write replaces the reservation with the stored bytes. Deleting the transfer releases any unused reservation.

The API accepts authorized file uploads even if the manifest is missing. Until it arrives, `GET /secure/manifest/:uuid` returns `404`. Recipients need the manifest to decrypt the files. Retry a failed manifest request with the original JSON and enable sharing once the manifest and at least one file are saved.

Publish `manifest.json` once as `application/json`. Requests must be uncompressed and at most 1 KiB. The request body and the GET response use the same schema. This example uses the fixed test values from [the compatibility fixture](./test/manifest.ts).

```json
{
  "version": 2,
  "kdf": {
    "algorithm": "Argon2id",
    "iterations": 2,
    "memoryMiB": 64
  },
  "salt": "CAgICAgICAgICAgICAgICA",
  "nonce": "CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJ",
  "wrappedTransferKey": "BWv69VQUnOmGa3ZGn3Uff4O-tWMJ91Xdmk8rA0uPNmN-Y0E72FVupmNeh0yXWHsw"
}
```

Encode the 16-byte salt, 24-byte nonce and 48-byte wrapped transfer key as unpadded Base64URL. Generate a fresh salt, nonce and transfer key for each transfer. The API rejects extra fields, including file lists and sender credentials. Retrying with the same values in a different order returns `204`. Changing any value after publication returns `409` for an otherwise valid manifest.

Send multipart `file` and optional `thumbnail` with the same encrypted filename. Reuse that name for retries and deletions. A secure filename can contain up to 151 UTF-8 bytes before encryption.
The upload returns one listing entry with the encrypted name in both `slug` and `filename`, the stored ciphertext size, the file's `expiresAt` and the encrypted preview path if present. `thumbnailLargeUrl` is always `null`.

Recipients first fetch the manifest and unlock the key locally. Then `GET /api/v2/secure/download/:uuid` through the web proxy lists the encrypted names and sizes. Each entry has the same value in `filename` and `slug`, an expiry and optional `thumbnailUrl`. The browser decrypts names and content locally. Adding or removing a file leaves the manifest unchanged.

With the default [transfer limits](#transfer-limits), each encrypted original must be between 41 and 100,001,656 bytes on upload. Stored originals shorter than 41 bytes are omitted from listings and unavailable for download or preview.

The API stores and returns every nonempty `thumbnail` byte for byte. There is no separate preview size limit. The transfer and shared storage budgets still apply, and the entire request must fit any proxy limit. An empty or omitted preview clears the previous preview on replacement. The listing then returns `null` for `thumbnailUrl`. See [OpenAPI](./openapi.yaml) for the request and response schemas.

## Storage and cleanup

The [SQLite WAL handoff](handoffs/sqlite-wal.md) covers transfer access, [file UUIDs](handoffs/sqlite-wal.md#file-uuids), expiry and [Secure manifest storage](handoffs/secure-manifest.md). The following layout describes the current filesystem implementation.

### Standard transfers

The app uses canonical, unpadded Base64URL to encode UTF-8 folder and file names. `slug` encodes the whole original filename, including its extension.

| Content          | Location under `UPLOAD_DIR`                             |
| ---------------- | ------------------------------------------------------- |
| Sender access    | `<base64url(uuid)>/access.json`                         |
| Original files   | `<base64url(uuid)>/<slug>`                              |
| Staged uploads   | `.incoming/<random-filename>`                           |
| Desktop previews | `.thumbs/<base64url(uuid)>/<slug>/thumbnail.webp`       |
| Large previews   | `.thumbs/<base64url(uuid)>/<slug>/thumbnail-large.webp` |

[`StagedUpload`](./src/transfer/staged-upload.ts) writes each multipart file to a random path in `.incoming`. Only the final file uses `slug`. Each file keeps its own cleanup deadline when sender access is renewed.

Run **one API process for both storage roots**. The filesystem holds the transfer data and the process tracks shared limits in memory. The service account needs permission to create, read, write and delete files and folders there. Restrict write access to that account. Use ordinary directories with no symbolic links or junctions. File operations reject linked groups, originals and preview paths. Use independent files instead of hard links.

In both modes, different uploads can stream in parallel. For the same transfer, the server serializes publication, opening reads, deletion and cleanup. Both previews finish rendering before the original is replaced. Each preview becomes visible only after its write completes. An upload without a preview clears both old sizes. A rendering I/O error preserves the old upload. If publishing previews fails after the original has moved, the new original stays in place, partial previews are removed, and the request fails.

### Cleanup in both modes

On startup the API removes up to four abandoned staging entries at a time, then restores up to
four transfers at a time in each storage root. It reclaims expired folders due for cleanup and
empty Reverse Copy transfers before accepting requests. It restores sender deadlines and counts
stored files, including files outside recognized transfers. It checks the size of a Secure
manifest only when the folder contains one.

The shared budget counts the bytes in originals, all previews, `access.json`, `manifest.json` and temporary files. Streaming reserves space before writing each chunk. Replacing a file needs space for the staged copy while the old file still exists. Failed deletions stay charged until removal succeeds. The next cleanup retries discarded uploads and revoked transfers. If a transfer folder has been renamed for deletion, access stays revoked during retries.

While the server is running, the cleanup job checks both `UPLOAD_DIR` and `SECURE_UPLOAD_DIR` once a minute. The API stamps each original's modification time at publication, after receiving the upload and rendering any previews. Listing, downloads, preview access and cleanup use that timestamp across restarts. Preserve modification times when moving stored files. Folder retention starts at the folder's last modification time. Both storage roots stay in place.

Cleanup protects active uploads and keeps `access.json` and any `manifest.json` until it removes the transfer folder. Normally the folder must reach the configured age and transfer access must have expired. Cleanup also reclaims empty Reverse Copy folders as soon as writes end and no uploads remain in progress. Cleanup still removes expired files and subfolders inside the group. When other folders expire, cleanup removes them and their contents. This includes `.incoming` and `.thumbs`. Publishing a preview refreshes the shared `.thumbs` folder's timestamp so older folders cannot cause early removal of new previews.

The scheduler waits for both modes to finish before starting another sweep, even if one fails.
Each sweep checks the real path of both roots and skips any root whose path contains a symbolic
link or Windows junction. It processes up to eight entries at a time per directory tree and skips
missing paths and links.

For other filesystem failures, cleanup logs a generic message with a system error code or
`UNKNOWN`. It omits paths and raw error messages because either can reveal filenames and
transfer identifiers. A failed entry does not prevent the sweep from checking other entries.

Cleanup rechecks each expired transfer entry under the same lock used for replacement and deletion. If a request arrives before the sweep finishes, the API refreshes affected file counts and storage usage before applying upload limits or reporting Reverse Copy availability.

### Secure transfers

The same layout applies under `SECURE_UPLOAD_DIR`. The group contains `access.json` and encrypted originals named by their slugs. Publishing the encryption details adds `manifest.json` to the same group. The optional encrypted preview is in `.thumbs/<base64url(uuid)>/<slug>/thumbnail.webp`. The server streams multipart bytes into `.incoming` and renames completed files without running Sharp or FFmpeg.

Both modes create preview directories with mode `0700` and preview files with mode `0600` on systems that support Unix permissions. Use each file’s `expiresAt` from the listing for individual download and preview availability.

## Development commands

Run `npm run check` for formatting, lint, type checking, unit and end-to-end tests, and the production build. Run `npm audit` separately to check the locked dependencies against the registry. The type check includes tests, which the production build excludes.

```bash
npm run check
npm audit
```

| Command                | Purpose                                                                                               |
| ---------------------- | ----------------------------------------------------------------------------------------------------- |
| `npm run check`        | Run all local checks and build the application.                                                       |
| `npm start`            | Compile and start the application.                                                                    |
| `npm run start:dev`    | Compile and restart on changes.                                                                       |
| `npm run start:debug`  | Start watch mode with the Node debugger.                                                              |
| `npm run build`        | Compile the application to `dist/`, with entry point `dist/main.js`.                                  |
| `npm run start:prod`   | Run the compiled app. Build it first.                                                                 |
| `npm run typecheck`    | Check TypeScript, including unused locals and parameters, without emitting JavaScript.                |
| `npm test`             | Run unit tests once.                                                                                  |
| `npm run test:watch`   | Run unit tests in watch mode.                                                                         |
| `npm run test:e2e`     | Run HTTP and WebSocket end-to-end tests.                                                              |
| `npm run test:cov`     | Run unit tests with coverage.                                                                         |
| `npm run test:debug`   | Run unit tests with the Node debugger.                                                                |
| `npm run lint`         | Run type-aware Oxlint on the application, tests, helpers, scripts and Vitest configurations.          |
| `npm run lint:fix`     | Apply available Oxlint fixes. Review the changes before committing.                                   |
| `npm run format`       | Format all supported project files with Prettier, respecting the project ignore rules.                |
| `npm run format:check` | Check formatting without writing files.                                                               |
| `npm run deploy`       | Invoke the Nest CLI's Mau deployment workflow. See [Droplet deployment](#droplet-deployment) instead. |

The `overrides` in [package.json](./package.json) replace specific transitive versions used by the Nest CLI and Mau. Recheck them when upgrading those tools. Use `npm audit --omit=dev` to check just the production tree.

Vitest runs feature tests beside the code under `src/` and checks the formatting plugin under `scripts/`. The HTTP suites use [createTestApp](./test/create-test-app.ts) to apply the same [HTTP setup](./src/configure-http.ts) as the server, with temporary storage and a mock mail sender. The production build excludes tests and helpers. Prettier respects [.prettierignore](./.prettierignore), including the test and fixture exclusions.

Prettier and Oxlint share a [spacing rule](./scripts/block-spacing.cjs) for application code. Empty classes, constructors and other code blocks put the closing brace on the next line. Empty objects stay as `{}`. Prettier applies the same brace style to code examples in Markdown.

The [API contract tests](./src/transfer/transfer-routes.spec.ts) compare the package version, public API prefix, controller routes and upload error codes with [OpenAPI](./openapi.yaml). They check each shared transfer route for matching status codes and authentication requirements. The only extra transfer routes are Standard’s large preview and Secure’s manifest read and write.

The video e2e suite uses generated [video fixtures](./src/thumbnail/fixtures/README.md). Real decoding tests run when `FFMPEG_PATH` (or `ffmpeg` on PATH) passes a version check. Otherwise Vitest reports them as skipped. Missing-executable upload tests always run. For complete video validation on Windows, set the path in the test shell.

```powershell
$env:FFMPEG_PATH = 'C:/tools/ffmpeg/bin/ffmpeg.exe'
npm.cmd run test:e2e
```

On Linux or macOS, use `FFMPEG_PATH=/path/to/ffmpeg npm run test:e2e`, or leave it unset when FFmpeg is on PATH.

## Droplet deployment

Deploy API 2.1.0 with a compatible Web build. Keep the `/api/v2` prefix and enable [WebSocket upgrades](#receive-events) for `/api/v2/events`. Clients must read `slug` from upload responses and file listings in both modes. The field rename preserves file URLs and storage paths.

When upgrading from a version before 2.0.0, allow existing transfers to expire before switching. Earlier sender credentials and encrypted manifests cannot be converted by this release. See the [2.0.0 migration notes](./CHANGES.md#breaking-changes-1) for storage paths, limits and client changes.

[Snap Copy Ops](https://github.com/ricardosaracino/snap-copy-ops) maintains the production configuration for the API and web app.

- Review [upgrade compatibility](https://github.com/ricardosaracino/snap-copy-ops#production-layout) and the [API environment](https://github.com/ricardosaracino/snap-copy-ops#api-environment) before changing storage paths or retention.
- Configure [Nginx](https://github.com/ricardosaracino/snap-copy-ops#nginx-reference-configuration) for both sharing modes, including upload limits and transfer headers.
- Follow the [API deployment steps](https://github.com/ricardosaracino/snap-copy-ops#deploy-the-api) and [verification and rollback guide](https://github.com/ricardosaracino/snap-copy-ops#verify-and-roll-back).

## Privacy Policy

The [Snap Copy Privacy Policy](./PRIVACY.md) explains what a sharing link reveals, how expiry
and deletion work, and what Snap Copy records when cleanup fails.

## License

Snap Copy API is licensed under the [MIT License](./LICENSE).

Copyright (c) 2026 Ricardo Saracino.

Third-party dependencies retain their own licenses and copyright notices. The application license does not change the ownership or licensing of files uploaded through Snap Copy.
