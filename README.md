<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

Snap Copy API is a [Nest](https://github.com/nestjs/nest) application that uploads files directly to local disk using Multer.

## Deployment

From your backend project directory:

```bash
npm ci
npm run build

scp -r dist package.json package-lock.json root@snapcopy.duckdns.org:/opt/snapcopy/api/
```
On your Droplet:

```bash
cd /opt/snapcopy/api
npm ci --omit=dev


sudo systemctl daemon-reload
sudo systemctl enable --now snapcopy-api
sudo systemctl status snapcopy-api

sudo journalctl -u snapcopy-api -f
```


## Project setup

```bash
$ npm install
```

Copy `.env.example` to `.env` if a local `.env` does not already exist. Settings are loaded through `@nestjs/config`; restart the server after changing them. Environment variables supplied by the process take precedence over `.env`.

## UI API client

Use [openapi.yaml](./openapi.yaml) to generate the UI API service. The OpenAPI 3.0.3 contract defines `uploadFile`, `listFiles`, `downloadFile`, `getThumbnail`, and `deleteFile`, including multipart uploads, JSON responses and errors, binary downloads, image previews, and deletion.

Configure the generated client's base URL for the deployment (`http://localhost:3000` locally). `filename` is the original display name; `encFilename` is the encoded token to pass to download, thumbnail, and delete operations. Pass the original UUID and reuse `encFilename` without decoding or encoding it again. Browser clients need a same-origin deployment or a development/reverse proxy because the server does not enable CORS.

The upload response now contains `{ encFilename, filename }`, and the list contains objects instead of strings. Regenerate the UI client and update consumers together with this API change.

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

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ npm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Observability

In production applications, observability is essential for understanding how your system behaves, detecting issues early, and maintaining reliable performance.

[NestJS Observe](https://observe.nestjs.com) automatically instruments your NestJS application, giving you deep visibility into your system with minimal setup:

- **Distributed tracing:** Follow requests across services and understand how they flow through your system.
- **Waterfall analysis:** Visualize request execution and identify slow operations, bottlenecks, and unexpected delays.
- **Performance analysis:** Analyze application performance in real time and quickly pinpoint areas that need optimization.
- **Metrics:** Track key application and infrastructure metrics to understand system health and performance trends.
- **Logging:** Centralize and correlate logs with traces and other telemetry to make debugging easier.
- **Error tracking:** Detect errors quickly and investigate their root causes with the surrounding context.
- **SLA monitoring:** Track service-level objectives and identify when your application is approaching or exceeding defined thresholds.
- **Alarms and alerts:** Set up alerts for critical errors, performance degradation, SLA violations, and other anomalies so your team can react quickly.

To add it to this project, run this and approve the code it prints at [observe.nestjs.com/link](https://observe.nestjs.com/link) - signing up for free if you have no account:

```bash
$ npx @nestjs/observe link
```

It installs `@nestjs/observe`, wires it into `AppModule` and `main.ts`, and writes the app key and secret into `.env`, which every `nest start` script (`start`, `start:dev`, `start:debug`) then loads. In production, set `OBSERVE_APP_KEY` and `OBSERVE_APP_SECRET` in the environment instead.

Or do it by hand:

```bash
$ npm install @nestjs/observe
```

Then follow the [setup guide](https://docs.nestjs.com/observability/sdk) - it takes a single import and an app key.

The free plan needs no payment details and covers 300,000 events a month. You can also browse the [live demo](https://www.observe-demo.nestjs.com/dashboard) first - the whole dashboard over a busy service's data, with nothing to install.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Auto-instrument your application with [NestJS Observe](https://observe.nestjs.com). Distributed tracing, metrics, and logging made easy. Error tracking and performance monitoring for your NestJS applications.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).
