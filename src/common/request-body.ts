import { json, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { TRANSFER_JSON_BYTES } from '../transfer/transfer-limits.js';

const parseJson = json({ limit: TRANSFER_JSON_BYTES, inflate: false });

const parsePolicy = json({ limit: '64kb', inflate: false });

// Keep pre-parser failures consistent with the HTTP status the client receives.
export function rejectRequest(
  res: Response,
  statusCode: number,
  message: string,
  error?: string,
): void {

  res.status(statusCode).json({ statusCode, message, error });
}

// Only the configured method and subpath may submit JSON. Run before Nest's general parsers.
export function jsonBodyFor(
  method: 'POST' | 'PUT',
  matches: (path: string) => boolean,
  parser = parseJson,
): RequestHandler {

  return (req, res, next) => {

    if (req.method !== method || !matches(req.path)) {
      return requireEmptyBody(req, res, next);
    }

    if (!req.is('application/json')) {
      return rejectRequest(res, 415, 'Expected JSON');
    }

    // Parser errors can include private request data.
    parser(req, res, (error?: { status?: number }) => {

      if (error) {
        rejectRequest(res, error.status ?? 400, 'Invalid request');
      } else {
        next();
      }
    });
  };
}

const recover = jsonBodyFor('POST', (path) => /^\/[^/]+\/recover\/?$/i.test(path));

const policy = jsonBodyFor('PUT', (path) => /^\/[^/]+\/burn\/?$/i.test(path), parsePolicy);

export const transferBody: RequestHandler = (req, res, next) => {

  return (req.method === 'PUT' ? policy : recover)(req, res, next);
};

// Express strips the route prefix. The transfer manager validates the UUID later.
export function hasSingleTransferIdSegment(path: string): boolean {

  return /^\/[^/]+\/?$/.test(path);
}

export function requireEmptyBody(req: Request, res: Response, next: NextFunction): void {

  if (Number(req.headers['content-length']) || req.headers['transfer-encoding']) {
    return rejectRequest(res, 400, 'Request body must be empty');
  }

  next();
}
