import type { NextFunction, Request, Response } from 'express';
import type { IncomingMessage } from 'node:http';
import { rejectRequest } from './request-body.js';

export function secureTransport(request: IncomingMessage): boolean {

  if ('encrypted' in request.socket && request.socket.encrypted === true) {
    return true;
  }

  // Only trust the same local reverse proxy as configureHttp.
  const remote = request.socket.remoteAddress;

  const local = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';

  return (
    local &&
    (request.headers['x-forwarded-proto'] === 'https' || process.env['NODE_ENV'] !== 'production')
  );
}

export function requireSecureTransport(req: Request, res: Response, next: NextFunction): void {

  if (!secureTransport(req)) {
    return rejectRequest(res, 403, 'HTTPS required');
  }

  next();
}
