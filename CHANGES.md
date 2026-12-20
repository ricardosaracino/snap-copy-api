# Changelog

## Unreleased

## [1.2.0] - Draft

### Technical Changes

- Update the API version to 1.2.0 in the npm package, lockfile, and OpenAPI contract.
- Document the proposed [Secure Transfer API](./docs/secure-transfer-handoff.md), including ciphertext storage, sender permissions and expiry.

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
