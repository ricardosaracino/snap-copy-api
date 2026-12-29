import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  hasSingleTransferIdSegment,
  jsonBodyFor,
  requireEmptyBody,
} from './common/request-body.js';
import { requireSecureTransport } from './common/secure-transport.js';
import { EventsAdapter } from './events/events.adapter.js';
import { requireUploadBody } from './transfer/receive-files.js';
import { transferResponseHeaders } from './transfer/transfer-headers.js';
import { transferPrefixes, transferRoutes } from './transfer/transfer-routes.js';

// Apply request limits before Nest's body parsers.
export function configureHttp(app: NestExpressApplication): void {

  app.set('trust proxy', 'loopback');
  app.useWebSocketAdapter(new EventsAdapter(app));

  const { environment, receive, tickets, transfer, upload, download, thumbnail, manifest } =
    transferRoutes;

  app.use(environment, transferResponseHeaders, requireEmptyBody);

  app.use(
    [receive, tickets],
    transferResponseHeaders,
    requireSecureTransport,
    jsonBodyFor('POST', (path) => path === '/'),
  );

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

  app.use(transferPrefixes.secure + manifest, jsonBodyFor('PUT', hasSingleTransferIdSegment));
}
