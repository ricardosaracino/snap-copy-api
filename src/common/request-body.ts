import { json, type NextFunction, type Request, type Response } from 'express';
import { TRANSFER_JSON_BYTES } from '../transfer/transfer-limits.js';

const parseJson = json({ limit: TRANSFER_JSON_BYTES, inflate: false });

// Only the collection POST and the per-transfer manifest PUT accept JSON.
export function requireReceiveBody(req: Request, res: Response, next: NextFunction): void {

  const parse = req.method === 'POST' && req.path === '/' ? requireJson : requireEmptyBody;

  parse(req, res, next);
}

export function requireManifestBody(req: Request, res: Response, next: NextFunction): void {

  const parse =
    req.method === 'PUT' && hasSingleTransferIdSegment(req.path) ? requireJson : requireEmptyBody;

  parse(req, res, next);
}

// Run before Nest's general parsers. Parser errors can include private request data.
function requireJson(req: Request, res: Response, next: NextFunction): void {

  if (!req.is('application/json')) {
    res.status(415).json({ statusCode: 415, message: 'Expected JSON' });

    return;
  }

  parseJson(req, res, (error?: { status?: number }) => {

    if (error) {
      const statusCode = error.status ?? 400;

      res.status(statusCode).json({ statusCode, message: 'Invalid request' });
    } else {
      next();
    }
  });
}

// Express strips the route prefix. The transfer manager validates the UUID later.
export function hasSingleTransferIdSegment(path: string): boolean {

  return /^\/[^/]+\/?$/.test(path);
}

export function requireEmptyBody(req: Request, res: Response, next: NextFunction): void {

  if (Number(req.headers['content-length']) || req.headers['transfer-encoding']) {
    res.status(400).json({ statusCode: 400, message: 'Request body must be empty' });

    return;
  }

  next();
}
