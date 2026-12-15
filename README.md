# Snap Copy API

[Live Snap Copy demo](https://snapcopy.cc/) · [OpenAPI contract](./openapi.yaml) · [API reference](#api-reference) · [Storage and cleanup](#storage-and-cleanup) · [Deployment](#droplet-deployment) · [Privacy Policy](#privacy-policy) · [License](#license)

Snap Copy is a NestJS 12 API for temporary file sharing. It stores originals on local disk, generates WebP previews with Sharp and optional FFmpeg, and sends support requests through Mailtrap. Files and folders expire after 60 minutes by default.

**Anyone who knows a group identifier can list, download, replace, or delete its files.** The API has no authentication. Use a dedicated upload directory and review [cleanup behavior](#storage-and-cleanup) before storing any files.

## Local development

Use npm with **Node.js 24.15+** on the 24.x line or **22.22.3+** on the 22.x line. The locked Nest CLI tooling also supports Node.js 26+. In Windows PowerShell, use `npm.cmd` if script execution is blocked and `curl.exe` for the curl examples.

Install the locked dependencies from the repository root.

```bash
npm ci
```

If you don't have a `.env` file, copy [.env.example](./.env.example) to `.env`. The example values are sufficient to try file operations locally. Set real [Mailtrap credentials](#configuration) before sending support email.

Start the development server.

```bash
npm run start:dev
```

In a second terminal at the repository root, use the included `LICENSE` file to try a round trip. These commands use a local group named `readme-smoke` and delete the uploaded copy at the end.

```bash
curl --fail -F "file=@LICENSE" http://localhost:3000/upload/readme-smoke
curl --fail http://localhost:3000/download/readme-smoke
curl --fail http://localhost:3000/download/readme-smoke/TElDRU5TRQ
curl --fail -X DELETE http://localhost:3000/upload/readme-smoke/TElDRU5TRQ
```

The upload returns `{"encFilename":"TElDRU5TRQ","filename":"LICENSE"}`. The download prints the license text. A successful delete returns HTTP 204 with an empty body.

## Configuration

The app loads settings through `@nestjs/config`. Values from the process environment override those in `.env`. Restart the app after changing settings.

| Variable                   | Default                     | Purpose                                                                                                           |
|----------------------------|-----------------------------|-------------------------------------------------------------------------------------------------------------------|
| `PORT`                     | `3000`                      | Port the API listens on.                                                                                          |
| `UPLOAD_DIR`               | `./uploads`                 | Dedicated storage folder, absolute or relative to the app's working directory.                                    |
| `UPLOAD_RETENTION_MINUTES` | `60`                        | Age in minutes at which files and folders expire. Must be a positive integer.                                     |
| `FFMPEG_PATH`              | `ffmpeg`                    | Optional executable name or absolute path for video previews. Missing FFmpeg does not prevent startup or uploads. |
| `MAILTRAP_API_TOKEN`       | Required                    | Nonblank Mailtrap Email Sending API token, without URL encoding.                                                  |
| `MAIL_FROM`                | Required                    | One sender email address on a verified Mailtrap sending domain.                                                   |
| `MAIL_TO`                  | Required                    | One support email address to receive messages.                                                                    |
| `MAIL_SUBJECT`             | `Snap Copy support request` | Subject used for every email. It can't be blank or contain line breaks or NUL characters.                         |

Startup validates the mail settings and retention period locally. Mailtrap checks the token when you send a message. Keep `.env` out of version control.

Startup rejects a blank `UPLOAD_DIR`, a filesystem root, the app's working directory, or any parent of that working directory. Omitting the variable selects `./uploads`. Use a directory that contains only files the API can delete.

### Optional FFmpeg setup

Install FFmpeg separately to enable MP4, MOV, and WebM previews. On Windows, use a build linked from the [official FFmpeg downloads page](https://ffmpeg.org/download.html). Add its `bin` directory to PATH or set an absolute executable path in `.env`.

```dotenv
FFMPEG_PATH=C:/tools/ffmpeg/bin/ffmpeg.exe
```

#### Rocky Linux 9

Run this one-time setup on the Droplet before stopping the API for deployment. Enable [Rocky's CRB and EPEL repositories](https://docs.rockylinux.org/teams/rel_eng/repo/), add RPM Fusion Free, then install its [FFmpeg package](https://download1.rpmfusion.org/free/el/updates/9/x86_64/repoview/ffmpeg.html).

| Step                        | Command on the Droplet                                                                          |
|-----------------------------|-------------------------------------------------------------------------------------------------|
| Install DNF plugins         | `sudo dnf install -y dnf-plugins-core`                                                          |
| Enable CRB                  | `sudo dnf config-manager --set-enabled crb`                                                     |
| Enable EPEL                 | `sudo dnf install -y epel-release`                                                              |
| Enable RPM Fusion Free      | `sudo dnf install -y https://mirrors.rpmfusion.org/free/el/rpmfusion-free-release-9.noarch.rpm` |
| Install FFmpeg              | `sudo dnf install -y ffmpeg`                                                                    |
| Confirm executable location | `command -v ffmpeg`                                                                             |
| Verify installation         | `/usr/bin/ffmpeg -version`                                                                      |

Set the absolute path printed by `command -v ffmpeg` in `/opt/snapcopy/api/.env`.

```dotenv
FFMPEG_PATH=/usr/bin/ffmpeg
```

The account running the API must be able to execute FFmpeg. If it is missing or cannot run, the API still starts and accepts video uploads with both thumbnail URLs set to `null`. The first failed executable launch logs a warning once per app process. Images and GIFs continue to use Sharp. Decoding support depends on the installed FFmpeg build.

## API reference

Use [openapi.yaml](./openapi.yaml) to generate a client or look up request and error schemas. The default base URL is `http://localhost:3000`. Browser apps need a shared origin or a proxy because the API does not enable CORS.

| Operation           | Request                                   | Success                                 |
|---------------------|-------------------------------------------|-----------------------------------------|
| `uploadFile`        | `POST /upload/:uuid`                      | `200` with `{ encFilename, filename }`. |
| `listFiles`         | `GET /download/:uuid`                     | `200` with `{ files: [...] }`.          |
| `downloadFile`      | `GET /download/:uuid/:encFilename`        | `200` with the original file bytes.     |
| `getThumbnail`      | `GET /thumbnail/:uuid/:encFilename`       | `200` with a WebP image.                |
| `getLargeThumbnail` | `GET /thumbnail/large/:uuid/:encFilename` | `200` with a larger WebP image.         |
| `deleteFile`        | `DELETE /upload/:uuid/:encFilename`       | `204` with no response body.            |
| `sendSupportEmail`  | `POST /mail`                              | `200` with `{ sent: true }`.            |

- `uuid` groups files together. Any nonempty identifier works. URL-encode the original identifier as one path segment.
- `filename` is the display name, including the extension.
- `encFilename` is the token returned by upload or list. Pass it unchanged when downloading, previewing, or deleting a file.

Error responses are JSON with `statusCode`, a string `message`, and an `error` label when available. An invalid `encFilename` returns `400` with `Invalid Base64URL encFilename`. Missing original files and thumbnails return `404`.

### Upload

Send one file in the multipart field named `file`. Let the HTTP client set the multipart boundary. The following examples assume you have a 16 KiB file named `report.pdf`.

```bash
curl "http://localhost:3000/upload/your-uuid" -F "file=@./report.pdf"
```

```json
{
  "encFilename": "cmVwb3J0LnBkZg",
  "filename": "report.pdf"
}
```

Uploading a file with the same name and UUID replaces the original and both previews. The app keeps the file's contents unchanged and accepts empty files too. It returns `200` once the file is saved and thumbnail processing has finished. A request without the `file` field returns `400`.

### List and download files

List files for the same identifier.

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
      "expiresAt": "2026-12-15T15:00:00.000Z",
      "thumbnailUrl": null,
      "thumbnailLargeUrl": null
    }
  ]
}
```

Files are listed by filesystem creation time, oldest first. Files created at the same time are sorted by `encFilename`. Reuploading a file uses the replacement's creation time for both ordering and expiry.

`expiresAt` is an ISO 8601 timestamp in UTC. The API adds `UPLOAD_RETENTION_MINUTES` (60 minutes by default) to the file's creation time. The [cleanup job](#storage-and-cleanup) checks once a minute, so a file can remain available briefly after expiry.

The list includes only regular files with valid encoded names. A missing or empty folder returns `{ "files": [] }`. The server reads metadata in batches of up to 64 entries and checks only matching preview directories. Listing creates no folders or previews.

`size` is the original file's current size in bytes, or `0` for an empty file. If a file disappears before its metadata can be read, it's left out of the list. `thumbnailUrl` and `thumbnailLargeUrl` are URLs relative to the API's base address. Each is `null` if its preview is unavailable.

Use the file's token to download it.

```bash
curl -OJ "http://localhost:3000/download/your-uuid/cmVwb3J0LnBkZg"
```

The API streams the file as `application/octet-stream`. The response includes its size in `Content-Length` and its original attachment name in `Content-Disposition`, with support for Unicode filenames. You can download each file in a separate request. If the file is missing or the token points to a folder, the API returns `404`.

### Thumbnails

For JPEG, PNG, WebP, and GIF uploads, Sharp generates both WebP previews at quality 80 from one shared input stream. With FFmpeg available, MP4, MOV, and WebM uploads get both previews from a single video frame.

| Client  | File-list field     | Maximum dimensions | Example URL for `photo.png`               |
|---------|---------------------|--------------------|-------------------------------------------|
| Desktop | `thumbnailUrl`      | 256 by 256 pixels  | `/thumbnail/your-uuid/cGhvdG8ucG5n`       |
| Android | `thumbnailLargeUrl` | 768 by 768 pixels  | `/thumbnail/large/your-uuid/cGhvdG8ucG5n` |

Both sizes preserve aspect ratio and orientation without cropping, padding, or enlargement. An 800 by 400 image produces 256 by 128 and 768 by 384 previews. Animations use the first frame. FFmpeg seeks to one second and tries the first frame if that seek produces no frame. The app detects formats from the uploaded bytes and preserves the original file.

Unsupported or corrupt media still uploads successfully without previews. Video previews are also skipped if FFmpeg is unavailable, its queue is full, or processing exceeds a limit. Each process runs up to two extractions and queues up to twenty in arrival order. A queued extraction can wait ten seconds. Once started, both frame attempts share a ten-second deadline. Frame output is limited to 4 MiB and diagnostic output to 64 KiB. Raw FFmpeg diagnostics stay out of the logs. Storage I/O errors still fail the upload.

Resolve the URL against the API origin. Previews are served inline as `image/webp` with `Cache-Control: no-store`. The URL stays the same after an overwrite, so fetch it again to show the replacement. Show a file-type icon if the URL is `null` or the preview request fails. Missing originals and previews return JSON `404` responses.

### Delete a file

Send the original UUID and the file's `encFilename` without a request body.

```bash
curl -X DELETE "http://localhost:3000/upload/your-uuid/cmVwb3J0LnBkZg"
```

On success, the API returns `204` and removes the file and both previews. The UUID folder and other files stay in place. It returns `404` if the file is missing, has already been deleted, or the token points to a folder.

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

## Storage and cleanup

The app uses canonical, unpadded Base64URL to encode UTF-8 folder and file names. `encFilename` encodes the whole original filename, including its extension.

| Content          | Location under `UPLOAD_DIR`                                        |
|------------------|--------------------------------------------------------------------|
| Original files   | `<base64url(uuid)>/<encFilename>`                                  |
| Staged uploads   | `.incoming/<random-filename>`                                      |
| Desktop previews | `.thumbnails/<base64url(uuid)>/<encFilename>/thumbnail.webp`       |
| Large previews   | `.thumbnails/<base64url(uuid)>/<encFilename>/thumbnail-large.webp` |

Multer gives each staged upload a random name in `.incoming`. Only the final file uses `encFilename`. Originals and previews from earlier versions keep their paths. The cleanup job also handles older staging subdirectories.

Run **one process per storage root**. The service account needs permission to create, read, write, and delete files and folders there. Use ordinary directories with no symbolic links or junctions.

Within a process, uploads and deletes for the same file run one at a time. Both previews finish rendering before the original is replaced. Each preview becomes visible only after its write completes. An upload without a preview clears both old sizes. A rendering I/O error preserves the old upload. If publishing previews fails after the original has moved, the new original stays in place, partial previews are removed, and the request fails.

While the server is running, the cleanup job checks everything under `UPLOAD_DIR` once a minute. File retention starts when the filesystem creates the file, including time spent staging the upload. If the filesystem reports a zero creation time, sorting and expiry use the file's last modification time. Folder retention starts at the folder's last modification time. The storage root stays in place.

**When a folder expires, cleanup deletes it and everything inside it, including newer files.** It also searches folders that haven't expired for files and subfolders that have. This includes `.incoming` and `.thumbnails`. Writing inside a subfolder doesn't always update its parent folders' timestamps. The app recreates its internal folders as needed.

Cleanup runs never overlap. Before each sweep, the job checks the real path of `UPLOAD_DIR`. If the directory or any parent is a symbolic link or Windows junction, it skips the entire sweep. Within the upload directory, it skips missing paths and does not follow links. It logs other filesystem errors and continues with the remaining entries.

## Development commands

Run these checks before deployment. The type check includes tests, which the production build excludes.

```bash
npm run typecheck
npm run lint
npm test
npm run test:e2e
npm run build
npm audit
```

| Command               | Purpose                                                                                               |
|-----------------------|-------------------------------------------------------------------------------------------------------|
| `npm start`           | Compile and start the application.                                                                    |
| `npm run start:dev`   | Compile and restart on changes.                                                                       |
| `npm run start:debug` | Start watch mode with the Node debugger.                                                              |
| `npm run build`       | Compile the application to `dist/`, with entry point `dist/main.js`.                                  |
| `npm run start:prod`  | Run the compiled app. Build it first.                                                                 |
| `npm run typecheck`   | Check TypeScript, including unused locals and parameters, without emitting JavaScript.                |
| `npm test`            | Run unit tests once.                                                                                  |
| `npm run test:watch`  | Run unit tests in watch mode.                                                                         |
| `npm run test:e2e`    | Run HTTP end-to-end tests.                                                                            |
| `npm run test:cov`    | Run unit tests with coverage.                                                                         |
| `npm run test:debug`  | Run unit tests with the Node debugger.                                                                |
| `npm run lint`        | Run type-aware Oxlint checks.                                                                         |
| `npm run format`      | Format TypeScript source files with Prettier.                                                         |
| `npm run deploy`      | Invoke the Nest CLI's Mau deployment workflow. The Rocky Linux Droplet uses the separate steps below. |

The `overrides` in [package.json](./package.json) replace specific transitive versions used by the Nest CLI and Mau. Recheck them when upgrading those tools. Use `npm audit --omit=dev` to check just the production tree.

Tests run with Vitest and live beside the feature code under `src/`, in `*.spec.ts` and `*.e2e-spec.ts` files. File tests use temporary storage. Mail tests use test settings and a mock sender, so they don't send any email.

The video e2e suite uses generated [video fixtures](./src/thumbnail/fixtures/README.md). Real decoding tests run when `FFMPEG_PATH` (or `ffmpeg` on PATH) passes a version check. Otherwise Vitest reports them as skipped. Missing-executable upload tests always run. For complete video validation on Windows, set the path in the test shell.

```powershell
$env:FFMPEG_PATH = 'C:/tools/ffmpeg/bin/ffmpeg.exe'
npm.cmd run test:e2e
```

On Linux or macOS, use `FFMPEG_PATH=/path/to/ffmpeg npm run test:e2e`, or leave it unset when FFmpeg is on PATH.

## Droplet deployment

Use these steps to update the Rocky Linux 9 Droplet at `ssh.snapcopy.cc`, with the app in `/opt/snapcopy/api` and the `snapcopy-api` systemd service. The server needs Node.js 22 or newer for Mailtrap. On your build machine, follow the [local development requirements](#local-development).

Set the service to run `node dist/main.js` with `WorkingDirectory=/opt/snapcopy/api` and `NODE_ENV=production`. The service account needs write access to `UPLOAD_DIR`. The app sets no file-size cap or request rate limit. Configure appropriate limits at your proxy before exposing the upload and mail routes publicly.

For video previews, complete the one-time [Rocky Linux 9 FFmpeg setup](#rocky-linux-9) and set `FFMPEG_PATH=/usr/bin/ffmpeg` in `/opt/snapcopy/api/.env` before stopping the API.

### Deploy from local PowerShell

Run the commands from the repository root. Build locally and verify the server's [configuration](#configuration) before stopping the service. The cleanup command removes **everything inside `/opt/snapcopy/api/dist`**, including hidden files. It preserves the server's `.env` and `uploads` directory. Keep any custom `UPLOAD_DIR` outside `dist`.

The API is unavailable from the service stop until the restart below. If cleanup, upload, or dependency installation fails, resolve the error and rerun the failed step successfully before restarting.

| Step                                        | Command                                                                                                     |
|---------------------------------------------|-------------------------------------------------------------------------------------------------------------|
| Install dependencies                        | `npm ci`                                                                                                    |
| Build                                       | `npm run build`                                                                                             |
| Stop service and clear remote build         | `ssh root@ssh.snapcopy.cc 'systemctl stop snapcopy-api && find /opt/snapcopy/api/dist -mindepth 1 -delete'` |
| Upload build and package files              | `scp -r dist package.json package-lock.json root@ssh.snapcopy.cc:/opt/snapcopy/api/`                        |
| Install production dependencies and restart | `ssh root@ssh.snapcopy.cc 'cd /opt/snapcopy/api && npm ci --omit=dev && systemctl restart snapcopy-api'`    |

### Verify the Droplet

Connect to the Droplet to check the service or change the server configuration.

```bash
ssh root@ssh.snapcopy.cc
```

The upload command copies only the build and package files. Keep the server's mail settings and FFmpeg path in `/opt/snapcopy/api/.env`. Replace the token placeholder with the actual value on the server.

```dotenv
MAILTRAP_API_TOKEN=your-mailtrap-api-token
MAIL_FROM=support@snapcopy.cc
MAIL_TO=support@snapcopy.cc
FFMPEG_PATH=/usr/bin/ffmpeg
```

See the [configuration table](#configuration) for optional settings. To edit the server's settings, run `nano /opt/snapcopy/api/.env`.

Installing dependencies on the Droplet gives Sharp the native packages it needs for that server. FFmpeg is installed separately using the [Rocky Linux 9 setup table](#rocky-linux-9). Verify `/usr/bin/ffmpeg -version` as the service account before restarting.

If you changed the configuration, restart the service.

```bash
systemctl restart snapcopy-api
```

Verify startup, check the API, and watch the logs.

```bash
systemctl status snapcopy-api --no-pager
curl --fail "http://127.0.0.1:3000/download/readme-smoke"
journalctl -u snapcopy-api -n 50 -f
```

If your `PORT` is different from `3000`, update it in the curl command. The list request should return `200`, with `{ "files": [] }` if that identifier has no files. Press `Ctrl+C` to stop following the logs. The API will keep running.

## Privacy Policy

The [Snap Copy Privacy Policy](./PRIVACY.md) explains who can access shared files, how long Snap Copy stores them, and how it handles support messages.

## License

Snap Copy API is licensed under the [MIT License](./LICENSE).

Copyright (c) 2026 Ricardo Saracino.

Third-party dependencies retain their own licenses and copyright notices. The application license does not change the ownership or licensing of files uploaded through Snap Copy.
