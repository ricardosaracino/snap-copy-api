import type { NestExpressApplication } from '@nestjs/platform-express';
import type { RequestHandler } from 'express';
import {
  hasSingleTransferIdSegment,
  jsonBodyFor,
  requireEmptyBody,
  transferBody,
} from './common/request-body.js';
import { requireSecureTransport } from './common/secure-transport.js';
import { EventsAdapter } from './events/events.adapter.js';
import { configureSwagger } from './swagger.js';
import { requireUploadBody } from './transfer/receive-files.js';
import { transferResponseHeaders } from './transfer/transfer-headers.js';
import {
  originalRoute,
  senderStatusRoute,
  transferPrefixes,
  transferRoutes,
} from './transfer/transfer-routes.js';

// Listings, previews, manifests and deadline checks can be read without a credential.
const protectSender: RequestHandler = (req, res, next) => {

  const read = req.method === 'GET' || req.method === 'HEAD';

  if (read && req.headers.authorization === undefined) {
    return next();
  }

  requireSecureTransport(req, res, next);
};

// Apply request limits before Nest's body parsers.
export function configureHttp(app: NestExpressApplication): void {

  app.set('trust proxy', 'loopback');
  app.useWebSocketAdapter(new EventsAdapter(app));

  configureSwagger(app);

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
    // These reads carry a private snapshot or issue a claim even without a writer header.
    app.use([prefix + senderStatusRoute, prefix + originalRoute], requireSecureTransport);
    app.use(prefix + transfer, protectSender, transferBody);
    app.use([prefix + download, prefix + thumbnail], protectSender, requireEmptyBody);
    app.use(prefix + upload, requireSecureTransport, requireUploadBody);
  }

  app.use(
    transferPrefixes.secure + manifest,
    protectSender,
    jsonBodyFor('PUT', hasSingleTransferIdSegment),
  );
}
