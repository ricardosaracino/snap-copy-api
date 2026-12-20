import type { NextFunction, Request, Response } from 'express';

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
