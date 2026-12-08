# Snap Copy API

**[Live Snap Copy Demo](https://snapcopy.cc/)**

Snap Copy API is built with NestJS 12 and stores files on local disk. You can upload, list, download, preview, and delete files grouped under an identifier, or send support emails through Mailtrap. Sharp generates image previews, and a scheduled job removes expired files and folders after 60 minutes by default.

## Local development

Use npm with **Node.js 24.x (24.15.0 or later)** or **22.x (22.22.3 or later)**. These minimum versions come from the packages in the lockfile, including the Nest CLI's schematics tools.

From the project folder, install the package versions listed in the lockfile:

```bash
npm ci
```

Copy [.env.example](./.env.example) to `.env` if you don't already have one. Fill in `MAILTRAP_API_TOKEN`, `MAIL_FROM`, and `MAIL_TO` using the [Configuration](#configuration) section below, then start the development server:

```bash
npm run start:dev
```

The API runs at `http://localhost:3000` by default. If Windows PowerShell blocks the `npm.ps1` wrapper, use `npm.cmd` for the npm commands.

## Configuration

The app loads settings through `@nestjs/config`. Values from the process environment override those in `.env`. Restart the app after changing settings.

| Variable                   | Default                     | Purpose                                                                                       |
| -------------------------- | --------------------------- | --------------------------------------------------------------------------------------------- |
| `PORT`                     | `3000`                      | Port the API listens on.                                                                      |
| `UPLOAD_DIR`               | `./uploads`                 | Folder for stored files. Use an absolute path or one relative to the app's working directory. |
| `UPLOAD_RETENTION_MINUTES` | `60`                        | Age in minutes at which files and folders expire. Must be a positive integer.                 |
| `MAILTRAP_API_TOKEN`       | Required                    | Your Mailtrap Email Sending API token. It can't be blank; use it without URL encoding.        |
| `MAIL_FROM`                | Required                    | One sender email address on a verified Mailtrap sending domain.                               |
| `MAIL_TO`                  | Required                    | One support email address to receive messages.                                                |
| `MAIL_SUBJECT`             | `Snap Copy support request` | Subject used for every email. It can't be blank or contain line breaks or NUL characters.     |

You'll need the mail settings even if you're only using the file endpoints. The app won't start if mail settings are missing or invalid, or if the retention value is invalid. Startup checks the mail settings locally; Mailtrap checks the token's permissions when you send a message.

## API reference

[openapi.yaml](./openapi.yaml) describes the requests, responses, and errors in OpenAPI 3.0.3 format. You can use it to generate a UI client. Set the client's base URL to the API server you're using.

| Operation          | Request                             | Success                                 |
| ------------------ | ----------------------------------- | --------------------------------------- |
| `uploadFile`       | `POST /upload/:uuid`                | `200` with `{ encFilename, filename }`. |
| `listFiles`        | `GET /download/:uuid`               | `200` with `{ files: [...] }`.          |
| `downloadFile`     | `GET /download/:uuid/:encFilename`  | `200` with the original file bytes.     |
| `getThumbnail`     | `GET /thumbnail/:uuid/:encFilename` | `200` with a WebP image.                |
| `deleteFile`       | `DELETE /upload/:uuid/:encFilename` | `204` with no response body.            |
| `sendSupportEmail` | `POST /mail`                        | `200` with `{ sent: true }`.            |

The API doesn't require authentication. CORS isn't enabled, so browser apps need to share the API's origin or connect through a development or reverse proxy.

`uuid` groups files together. It can be any nonempty string; it doesn't have to follow the UUID format. Send the original value, URL-encoded as one path segment. Use `filename` as the display name and pass `encFilename` as-is when downloading, previewing, or deleting a file. Don't decode or encode it again.

Error responses are JSON with `statusCode`, a string `message`, and an `error` label when available. An invalid `encFilename` returns `400` with `Invalid Base64URL encFilename`. Missing original files and thumbnails return `404`.

For the file request examples below, use `curl.exe` in Windows PowerShell.

### Upload

Send one file in the multipart field named `file`. Let the HTTP client set the multipart boundary.

```bash
curl "http://localhost:3000/upload/your-uuid" -F "file=@./report.pdf"
```

```json
{
  "encFilename": "cmVwb3J0LnBkZg",
  "filename": "report.pdf"
}
```

Uploading a file with the same name and UUID replaces the original and its preview. The app keeps the file's contents unchanged and accepts empty files too. It returns `200` once the file is saved and thumbnail processing has finished. A request without the `file` field returns `400`.

### List and download files

List files for an identifier:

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

Files are listed by their filesystem creation time, oldest first. Files created at the same time are sorted by `encFilename`. Reuploading a file uses the replacement's creation time, so it may move in the list.

The list includes only regular files with valid encoded names. A missing or empty folder returns `{ "files": [] }`. Listing files doesn't create any folders.

`size` is the original file's current size in bytes, or `0` for an empty file. If a file disappears before its metadata can be read, it's left out of the list. `thumbnailUrl` is a URL relative to the API's base address, or `null` if there's no preview.

Use the file's token to download it:

```bash
curl -OJ "http://localhost:3000/download/your-uuid/cmVwb3J0LnBkZg"
```

The API streams the file as `application/octet-stream`. The response includes its size in `Content-Length` and its original attachment name in `Content-Disposition`, with support for Unicode filenames. You can download each file in a separate request. If the file is missing or the token points to a folder, the API returns `404`.

### Thumbnails

For JPEG, PNG, WebP, and GIF uploads, the app creates a WebP preview at quality 80, up to 256 by 256 pixels. It keeps the aspect ratio, corrects orientation, and leaves small images at their original size. For animations, it uses the first frame. The app checks the file's contents to identify the image type. Unsupported images and images it can't decode still upload successfully, without a preview.

For `photo.png`, a preview URL looks like `/thumbnail/your-uuid/cGhvdG8ucG5n`. Resolve `thumbnailUrl` using the API's base address, then use it as the image source. Show a file-type icon when the URL is `null` or the preview request fails.

Previews are served inline as `image/webp` with `Cache-Control: no-store`. The URL stays the same when you overwrite a file, so fetch it again to show the updated preview. Missing originals or previews return JSON `404` responses. Listing files or fetching a preview doesn't generate new thumbnails.

### Delete a file

Send the original UUID and the file's `encFilename`. You don't need a request body:

```bash
curl -X DELETE "http://localhost:3000/upload/your-uuid/cmVwb3J0LnBkZg"
```

On success, the API returns `204` and removes the file and its preview. The UUID folder and other files stay in place. It returns `404` if the file is missing, has already been deleted, or the token points to a folder.

### Support email

Send `from`, `subject`, and `body` as strings in a JSON body. All three fields are required. `from` must be a single email address, and `subject` and `body` can't be empty or contain only whitespace. The app trims surrounding whitespace from `from` and `subject`, leaves the body text as-is, and ignores extra properties.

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

Every email uses the sender, recipient, and fixed subject from your settings. The `from` address in the request becomes `Reply-To`, and the submitted address and subject appear at the top of the body. The email includes HTML-escaped text and a plain-text version, with the body's whitespace and line breaks preserved.

The app sends through the Mailtrap SDK once and doesn't retry. After Mailtrap accepts the email, the API returns `200` with `{ "sent": true }`. Delivery to the inbox happens afterward.

Invalid input returns `400`. A provider rejection, network failure, timeout, or response that doesn't confirm acceptance returns `502` with `Unable to send support email`. If sending fails, the log contains a generic message and the provider's HTTP status when available. Credentials and submitted content stay out of the logs.

## Storage and cleanup

The app uses canonical, unpadded Base64URL to encode UTF-8 folder and file names. `encFilename` encodes the whole original filename, including its extension.

| Content        | Location under `UPLOAD_DIR`                                  |
| -------------- | ------------------------------------------------------------ |
| Original files | `<base64url(uuid)>/<encFilename>`                            |
| Staged uploads | `.incoming/<temporary-id>/<encFilename>`                     |
| Previews       | `.thumbnails/<base64url(uuid)>/<encFilename>/thumbnail.webp` |

Multer saves uploads in a temporary folder before moving them into place. Within one app process, changes to the same file happen one at a time. Each preview becomes available all at once, after it's fully written. Overwriting a file replaces its preview, or removes the old preview if the new file can't be previewed. Staging files and previews don't appear in file listings.

Run one app process per storage root. The user running it needs permission to create, read, write, and delete files and folders there. The app manages this storage and expects ordinary files and folders, without symlinks or junctions.

While the server is running, the cleanup job checks everything under `UPLOAD_DIR` once a minute. A file or folder expires when its own filesystem modification time is at least `UPLOAD_RETENTION_MINUTES` old. The storage root stays in place.

**When a folder expires, cleanup deletes it and everything inside it, including newer files.** It also searches folders that haven't expired for files and subfolders that have. This includes `.incoming` and `.thumbnails`. Writing inside a subfolder doesn't always update its parent folders' timestamps. The app recreates its internal folders as needed.

Only one cleanup run happens at a time. It skips paths that have already disappeared. Other filesystem errors are logged, and cleanup continues with the remaining files and folders.

## Development commands

| Command               | Purpose                                                              |
| --------------------- | -------------------------------------------------------------------- |
| `npm start`           | Compile and start the application.                                   |
| `npm run start:dev`   | Compile and restart on changes.                                      |
| `npm run start:debug` | Start watch mode with the Node debugger.                             |
| `npm run build`       | Compile the application to `dist/`, with entry point `dist/main.js`. |
| `npm run start:prod`  | Run the compiled app. Build it first.                                |
| `npm test`            | Run unit tests once.                                                 |
| `npm run test:watch`  | Run unit tests in watch mode.                                        |
| `npm run test:e2e`    | Run HTTP end-to-end tests.                                           |
| `npm run test:cov`    | Run unit tests with coverage.                                        |
| `npm run test:debug`  | Run unit tests with the Node debugger.                               |
| `npm run lint`        | Run type-aware Oxlint checks.                                        |
| `npm run format`      | Format TypeScript source files with Prettier.                        |

Build the app before starting it in production mode:

```bash
npm run build
npm run start:prod
```

Tests run with Vitest and live beside the feature code under `src/`, in `*.spec.ts` and `*.e2e-spec.ts` files. File tests use temporary storage. Mail tests use test settings and a mock sender, so they don't send any email.

## Droplet deployment

Use these steps to update the Droplet at `ssh.snapcopy.cc`, with the app in `/opt/snapcopy/api` and the `snapcopy-api` systemd service. The server needs Node.js 22 or newer for Mailtrap. On your build machine, follow the [local development requirements](#local-development).

Set the service to run `dist/main.js` with `WorkingDirectory=/opt/snapcopy/api`. The user running the service needs write access to `UPLOAD_DIR`.

**Build, clear the remote build directory, and upload from the repository root in local PowerShell:**

Build locally before stopping the service. The cleanup command below removes all contents of `/opt/snapcopy/api/dist`, including hidden files and subdirectories, while keeping the directory itself. It preserves the server's `.env` and `uploads` directory. Keep any custom `UPLOAD_DIR` outside `dist`.

The API is unavailable from the service stop until the restart below. If cleanup, upload, or dependency installation fails, resolve the error and rerun the failed step successfully before restarting.

```bash 
npm ci

npm run build

ssh root@ssh.snapcopy.cc 'systemctl stop snapcopy-api && find /opt/snapcopy/api/dist -mindepth 1 -delete'

scp -r dist package.json package-lock.json root@ssh.snapcopy.cc:/opt/snapcopy/api/

ssh root@ssh.snapcopy.cc 'npm ci --omit=dev && systemctl restart snapcopy-api'

```

**Connect to the Droplet:**

```bash
ssh root@ssh.snapcopy.cc
```

Keep `/opt/snapcopy/api/.env` on the server up to date. The upload command copies only the build and package files. Before restarting, check that the server has valid mail settings, for example:

```dotenv
MAILTRAP_API_TOKEN=your-mailtrap-api-token
MAIL_FROM=support@snapcopy.cc
MAIL_TO=support@snapcopy.cc
```

See the [configuration table](#configuration) for optional settings. To edit the server's settings, run `nano /opt/snapcopy/api/.env`.

**Update configuration (if needed), then restart:**

```bash
systemctl restart snapcopy-api
```

Installing dependencies on the Droplet gives Sharp the native packages it needs for that server.

**Verify startup, check the API, and watch logs:**

```bash
systemctl status snapcopy-api --no-pager
curl --fail "http://127.0.0.1:3000/download/readme-smoke"
journalctl -u snapcopy-api -n 50 -f
```

If your `PORT` is different from `3000`, update it in the curl command. The list request should return `200`, with `{ "files": [] }` if that identifier has no files. Press `Ctrl+C` to stop following the logs. The API will keep running.

## License

Snap Copy API is licensed under the [MIT License](./LICENSE).

Copyright (c) 2026 Ricardo Saracino.

Third-party dependencies retain their own licenses and copyright notices. The application license does not change the ownership or licensing of files uploaded through Snap Copy.
