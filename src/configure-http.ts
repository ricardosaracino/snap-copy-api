import type { NestExpressApplication } from '@nestjs/platform-express';
import { requireEmptyBody } from './common/request-body.js';
import { requireManifestBody } from './secure/secure-request.js';
import { requireUploadBody } from './transfer/receive-files.js';
import { transferResponseHeaders } from './transfer/transfer-headers.js';
import { transferPrefixes, transferRoutes } from './transfer/transfer-routes.js';

// Apply request limits before Nest's body parsers.
export function configureHttp(app: NestExpressApplication): void {

  app.set('trust proxy', 'loopback');

  app.use('/environment', transferResponseHeaders, requireEmptyBody);

  const { transfer, upload, download, thumbnail, manifest } = transferRoutes;

  app.use(
    [transfer, upload, download, thumbnail, transferPrefixes.secure],
    transferResponseHeaders,
  );

  for (const prefix of Object.values(transferPrefixes)) {
    app.use(
      [transfer, download, thumbnail].map((route) => prefix + route),
      requireEmptyBody,
    );
    app.use(prefix + upload, requireUploadBody);
  }

  app.use(transferPrefixes.secure + manifest, requireManifestBody);
}
