import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WsAdapter } from '@nestjs/platform-ws';
import type { VerifyClientCallbackSync, WebSocketServer } from 'ws';
import { z } from 'zod';
import { secureTransport } from '../common/secure-transport.js';
import { grantToken } from '../common/transfer-access.js';
import { transferRoutes } from '../transfer/transfer-routes.js';

const envelope = {
  v: z.literal(1),
  sub: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
};

const frame = z.discriminatedUnion('type', [
  z.strictObject({
    ...envelope,
    type: z.literal('subscribe'),
    ticket: grantToken,
  }),
  z.strictObject({ ...envelope, type: z.literal('unsubscribe') }),
]);

export type EventFrame = z.infer<typeof frame>;

export const MAX_BUFFERED = 64 * 1024;

function messageParser(data: unknown) {

  if (typeof data === 'string') {
    try {

      const parsed = frame.safeParse(JSON.parse(data));

      if (parsed.success) {
        return { event: 'frame', data: parsed.data };
      }

    } catch {
      // Do not log the malformed frame or any ticket it might contain.
    }
  }

  return { event: 'frame', data: null };
}

export class EventsAdapter extends WsAdapter {

  private readonly origins: Set<string>;

  constructor(app: INestApplication) {

    super(app, {
      messageParser,
      maxPayload: 4096,
      maxSendBufferSize: MAX_BUFFERED,
      maxConcurrentMessages: 1,
    });

    const defaults =
      process.env['NODE_ENV'] === 'production'
        ? 'https://snapcopy.cc'
        : 'https://snapcopy.cc,http://localhost:4200';

    const configured = app.get(ConfigService).get<string>('EVENT_ORIGINS', defaults);

    this.origins = new Set(
      configured
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
    );
  }

  override create(port: number, options?: Record<string, unknown>): WebSocketServer {

    const verifyClient: VerifyClientCallbackSync = ({ req }) =>
      req.url === transferRoutes.events &&
      secureTransport(req) &&
      req.headers['sec-websocket-protocol'] === undefined &&
      (req.headers.origin === undefined || this.origins.has(req.headers.origin));

    return super.create(port, { ...options, verifyClient });
  }
}
