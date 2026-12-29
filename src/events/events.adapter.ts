import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WsAdapter } from '@nestjs/platform-ws';
import type { VerifyClientCallbackSync, WebSocketServer } from 'ws';
import { z } from 'zod';
import { secureTransport } from '../common/secure-transport.js';
import { grantToken } from '../common/transfer-access.js';
import { transferRoutes } from '../transfer/transfer-routes.js';

export const FRAME_EVENT = 'frame';

export const FRAME_VERSION = 1;

export const MAX_BUFFERED = 64 * 1024;

const envelope = {
  v: z.literal(FRAME_VERSION),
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

function messageParser(data: unknown) {

  let parsed: EventFrame | undefined;

  if (typeof data === 'string') {
    try {

      parsed = frame.safeParse(JSON.parse(data)).data;

    } catch {
      // Treat malformed JSON like an invalid frame without logging the ticket.
    }
  }

  return { event: FRAME_EVENT, data: parsed ?? null };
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
