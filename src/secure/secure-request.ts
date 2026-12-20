import { json, type NextFunction, type Request, type Response } from 'express';
import { hasSingleTransferIdSegment, requireEmptyBody } from '../common/request-body.js';
import { manifestLimit } from './secure-manifest.js';

const parseManifest = json({ limit: manifestLimit, inflate: false });

// Install before Nest's general parsers. Never reflect a parser error or parse ciphertext as JSON.
export function requireManifestBody(req: Request, res: Response, next: NextFunction): void {

  if (req.method !== 'PUT' || !hasSingleTransferIdSegment(req.path)) {
    return requireEmptyBody(req, res, next);
  }

  const reject = (statusCode: number) => {

    res.status(statusCode).json({ statusCode, message: 'Invalid secure transfer request' });
  };

  if (!req.is('application/json')) {
    return reject(415);
  }

  parseManifest(req, res, (error?: { status?: number }) => {

    if (error) {
      reject(error.status ?? 400);
    } else {
      next();
    }
  });
}
