# Snap Copy API

Snap Copy API is a [Nest](https://github.com/nestjs/nest) application that uploads files directly to local disk using Multer and sends support requests by email.

## Deployment

For your existing Droplet at `snapcopy.duckdns.org`:

The Mailtrap SDK requires Node.js 22 or newer on the server.

**Build and upload from your local PowerShell terminal:**

```powershell
cd C:\Users\Ric\Projects\snap-copy-api
npm.cmd ci
npm.cmd run build
scp -r dist package.json package-lock.json root@snapcopy.duckdns.org:/opt/snapcopy/api/
```

Only upload after the build succeeds.

**Connect to the Droplet:**

```powershell
ssh root@snapcopy.duckdns.org
```

Ensure `/opt/snapcopy/api/.env` contains your real values for these required settings:

```dotenv
MAILTRAP_API_TOKEN=your-mailtrap-api-token
MAIL_FROM=support@snapcopy.cc
MAIL_TO=support@snapcopy.cc
```

When migrating from Mailtrap SMTP, use the password from the old `SMTP_URL` as `MAILTRAP_API_TOKEN` (URL-decode it if it was percent-encoded), then remove `SMTP_URL`. Update the Droplet's environment before restarting; the upload command does not copy your local `.env`.

Edit it if needed:

```bash
nano /opt/snapcopy/api/.env
```

**Install production dependencies on the Droplet, then restart:**

```bash
cd /opt/snapcopy/api &&
npm ci --omit=dev &&
systemctl restart snapcopy-api
```

The server-side install includes `mailtrap`. `MailService` renders support emails and sends them directly through `MailtrapClient`.

**Verify startup and watch logs:**

```bash
systemctl status snapcopy-api --no-pager
journalctl -u snapcopy-api -n 50 -f
```

Press `Ctrl+C` to stop watching logs; the API keeps running.

## Project setup

```bash
$ npm install
```

Copy `.env.example` to `.env` if a local `.env` does not already exist. Settings are loaded through `@nestjs/config`; restart the server after changing them. Environment variables supplied by the process take precedence over `.env`.

Configure the required `MAILTRAP_API_TOKEN`, `MAIL_FROM`, and `MAIL_TO` settings described under [Support email](#support-email) before starting the app, including before restarting an existing deployment. Missing or invalid mail configuration stops startup. Startup validates settings locally without contacting Mailtrap; token permissions are checked when sending.

## UI API client

Use [openapi.yaml](./openapi.yaml) to generate the UI API service. The OpenAPI 3.0.3 contract defines `uploadFile`, `listFiles`, `downloadFile`, `getThumbnail`, `deleteFile`, and `sendSupportEmail`, including multipart uploads, JSON responses and errors, binary downloads, image previews, deletion, and support requests.

Configure the generated client's base URL for the deployment (`http://localhost:3000` locally). `filename` is the original display name; `encFilename` is the encoded token to pass to download, thumbnail, and delete operations. Pass the original UUID and reuse `encFilename` without decoding or encoding it again. Browser clients need a same-origin deployment or a development/reverse proxy because the server does not enable CORS.

The upload response now contains `{ encFilename, filename }`, and the list contains objects instead of strings. Regenerate the UI client and update consumers together with this API change.

## Support email

Send `POST /mail` with a JSON body containing `from`, `subject`, and `body`. All three are required strings. `from` must be a single email address; `subject` and `body` must contain non-whitespace text. Surrounding whitespace is trimmed from `from` and `subject`; the body is preserved. Additional properties are ignored.

```bash
curl "http://localhost:3000/mail" \
  -H "Content-Type: application/json" \
  --data '{"from":"user@example.com","subject":"Upload issue","body":"My upload failed.\nPlease help."}'
```

In PowerShell:

```powershell
Invoke-RestMethod -Method Post -Uri 'http://localhost:3000/mail' -ContentType 'application/json' -Body (@{
  from = 'user@example.com'
  subject = 'Upload issue'
  body = "My upload failed.`nPlease help."
} | ConvertTo-Json)
```

The endpoint follows the API's existing unauthenticated access model. The email goes to the configured support address, from the configured sending address. The submitted `from` becomes `Reply-To`, so support can reply to the user. The email's subject is static; the submitted subject and address appear at the top of its body.

Messages use a simple HTML layout with an Arial/Helvetica/sans-serif font and a plain-text alternative. Submitted text is HTML-escaped, and body whitespace and line breaks are preserved.

| Setting              | Purpose                                                                                                                                |
|----------------------|----------------------------------------------------------------------------------------------------------------------------------------|
| `MAILTRAP_API_TOKEN` | Required nonblank Mailtrap Email Sending API token. Use the token directly, without URL encoding.                                      |
| `MAIL_FROM`          | Required single sending email address on a verified Mailtrap sending domain, for example `support@snapcopy.cc`.                        |
| `MAIL_TO`            | Required single support recipient, for example `support@snapcopy.cc`.                                                                  |
| `MAIL_SUBJECT`       | Optional static email subject; defaults to `Snap Copy support request`. Must be nonblank and contain no line breaks or NUL characters. |

The request makes one transactional send attempt through the [Mailtrap Node.js SDK](https://github.com/mailtrap/mailtrap-nodejs), with no retries, and waits for Mailtrap acceptance before returning HTTP `200`:

```json
{
  "sent": true
}
```

Success means Mailtrap accepted the email; inbox delivery happens afterward. Invalid input returns `400`. Provider rejections, network failures, timeouts, and responses that do not confirm acceptance return `502` with `Unable to send support email`, without exposing provider details. Errors use the existing `{ statusCode, message, error }` format with a string `message`. Each delivery failure produces one log containing only the HTTP status when available, without credentials or message content.

Mail tests exercise `MailService` with a mocked Mailtrap SDK and inert configuration; they send no external email. The request and response schemas are unchanged by the delivery-provider migration.

## Upload

Send `POST /upload/:uuid` as `multipart/form-data` with a file in the `file` field.

```bash
curl -X POST "http://localhost:3000/upload/your-uuid" -F "file=@./report.pdf"
```

In Windows PowerShell, use `curl.exe` for this command.

The endpoint saves the original at `UPLOAD_DIR/<base64url(uuid)>/<encFilename>`. `encFilename` is the canonical, unpadded Base64URL encoding of the entire UTF-8 filename, including its extension. Send the original UUID in the URL, percent-encoded as needed; UUIDs remain arbitrary nonempty strings. Uploading the same filename under the same UUID replaces the original and its preview. Original file contents are unchanged. It returns HTTP `200` after saving and thumbnail processing:

```json
{
  "encFilename": "cmVwb3J0LnBkZg",
  "filename": "report.pdf"
}
```

The example is stored at `UPLOAD_DIR/eW91ci11dWlk/cmVwb3J0LnBkZg`. A request without the `file` field returns `400`.

Multer stages each upload beneath `UPLOAD_DIR/.incoming` before publication. A per-file operation queue serializes publication and deletion within this application instance. Completed and failed publication attempts clean up their staged files. Deployment assumes one application process manages this local storage directory.

## List and download files

Send `GET /download/:uuid` to list files with their original names, sizes, and preview URLs:

```bash
curl "http://localhost:3000/download/your-uuid"
```

```json
{
  "files": [
    {
      "encFilename": "cmVwb3J0LnBkZg",
      "filename": "report.pdf",
      "size": 16384,
      "thumbnailUrl": null
    }
  ]
}
```

The endpoint returns `200` with entries sorted by filesystem creation time, oldest first. Files with equal creation times are sorted by `encFilename`. Reuploading a file uses the replacement file's creation time and may change its position. It includes only regular files with valid encoded names. Missing or empty directories return `{ "files": [] }`. Listing reads metadata without creating directories or rendering images.

`size` is the original file's size in bytes, including `0` for an empty file. It reflects the current file when listed, including after an overwrite. Format the byte count for display in the UI. Files removed before their metadata is read are omitted from the list.

Use `encFilename` directly in `GET /download/:uuid/:encFilename` to download a single file. The UI can make independent asynchronous requests for each file:

```bash
curl -OJ "http://localhost:3000/download/your-uuid/cmVwb3J0LnBkZg"
```

The response streams the file as `application/octet-stream`, with its size in `Content-Length` and its original filename (`report.pdf` in this example) in the attachment's `Content-Disposition`. Unicode filenames are supported. Missing files return `404`; malformed `encFilename` values return `400` with `Invalid Base64URL encFilename`. Storage is managed by this app and assumed to contain only ordinary files and directories, with no symlinks or junctions. Paths use encoded names beneath `UPLOAD_DIR`.

Directory names and encoded filenames use nonempty, canonical, unpadded Base64URL of UTF-8 text. Decoded dots, path separators, and NUL characters do not invalidate a storage name; filesystem paths use only the encoded names. Decoded filenames are passed to Express to format the attachment header.

Assume a clean upload directory. There is no migration, legacy-name fallback, or thumbnail backfill.

## Thumbnails

JPEG, PNG, WebP, and GIF uploads receive a WebP preview with quality 80. The preview fits within 256 × 256 pixels, preserves aspect ratio, corrects image orientation, and does not enlarge small images. Animated images use their first frame. Detection uses file content rather than the extension or supplied MIME type. Unsupported or undecodable images still upload successfully and have `thumbnailUrl: null`.

An image list entry looks like:

```json
{
  "encFilename": "cGhvdG8ucG5n",
  "filename": "photo.png",
  "size": 24576,
  "thumbnailUrl": "/thumbnail/your-uuid/cGhvdG8ucG5n"
}
```

Resolve `thumbnailUrl` against the API origin and use it as an `<img loading="lazy">` source. Show a file-type icon for `null` or a failed image request. The URL remains the same when the file is overwritten; request it again to display the updated preview.

`GET /thumbnail/:uuid/:encFilename` serves the current preview inline as `image/webp` with `Cache-Control: no-store`. Each successful request returns the preview bytes. Missing originals or previews return JSON `404` responses. This endpoint never generates previews on demand.

Previews live at `UPLOAD_DIR/.thumbnails/<base64url(uuid)>/<encFilename>/thumbnail.webp` and are published atomically. Overwrites replace the preview or clear it when replacement content is unsupported. Deletion removes both the original and its preview. Internal staging and thumbnail files never appear in download listings.

## Delete a file

Send `DELETE /upload/:uuid/:encFilename` using the original UUID and `encFilename` returned by upload or listing. No request body is needed.

```bash
curl -X DELETE "http://localhost:3000/upload/your-uuid/cmVwb3J0LnBkZg"
```

Use `curl.exe` in Windows PowerShell. A successful deletion returns `204` with no response body. A missing file or UUID directory, a repeated deletion, or an `encFilename` identifying a directory returns `404`. Malformed `encFilename` values return `400`.

Only the selected original and thumbnail are removed. The UUID directory and other files are retained. Once deleted, the file disappears from listings, and downloading its original or thumbnail returns `404`.

## Automatic cleanup

An application scheduler checks everything beneath `UPLOAD_DIR` once per minute. Files and directories expire when their own filesystem modified timestamp is at least `UPLOAD_RETENTION_MINUTES` old (60 minutes by default). The `UPLOAD_DIR` root itself is retained.

Expired directories are deleted recursively, including newer files or directories inside them. Unexpired directories are searched for expired descendants. This applies to all entries, including `.incoming` and `.thumbnails`; nested writes do not necessarily refresh an ancestor directory's timestamp. The app recreates staging and thumbnail directories as needed.

Cleanup runs while the server is running, normally within one minute of expiry. Runs do not overlap. Missing paths are ignored; other filesystem errors are logged and remaining entries are still processed. The existing assumption of one application process and ordinary files and directories, without symlinks or junctions, applies.

## Configuration

| Variable                   | Default     | Meaning                                                          |
|----------------------------|-------------|------------------------------------------------------------------|
| `PORT`                     | `3000`      | HTTP listening port                                              |
| `UPLOAD_DIR`               | `./uploads` | Storage directory, relative to the working directory or absolute |
| `UPLOAD_RETENTION_MINUTES` | `60`        | Expiry age in minutes; must be a positive integer                |

An invalid `UPLOAD_RETENTION_MINUTES` value prevents startup. Restart the server after changing it.

## Compile and run the project

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod
```

## Run tests

```bash
# unit tests
$ npm run test

# e2e tests
$ npm run test:e2e

# test coverage
$ npm run test:cov
```

## Mau deployment

For deployments configured with Mau, use the installed tooling through the project script:

```bash
npm run deploy
```
