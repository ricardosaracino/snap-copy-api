import { BadRequestException, HttpException, PayloadTooLargeException } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { hasSingleTransferIdSegment, requireEmptyBody } from '../common/request-body.js';
import type { UploadLimit } from './transfer-limits.js';
import type { StorePart } from './transfer-manager.js';

// Content-Length includes the boundaries and headers of up to two multipart parts.
const MULTIPART_ALLOWANCE = 64 * 1024;

// Run before body parsing and authentication in both modes.
export function requireUploadBody(req: Request, res: Response, next: NextFunction): void {

  if (req.method !== 'POST') {
    return requireEmptyBody(req, res, next);
  }

  if (!hasSingleTransferIdSegment(req.path)) {
    return sendUploadRouteNotFound(res);
  }

  if (!isUncompressedMultipartRequest(req)) {
    return sendUnsupportedUploadMediaType(res);
  }

  next();
}

function isUncompressedMultipartRequest(req: Request): boolean {

  return Boolean(req.is('multipart/form-data')) && !req.headers['content-encoding'];
}

function sendUploadRouteNotFound(res: Response): void {

  res.status(404).json({ statusCode: 404, message: 'Upload route not found', error: 'Not Found' });
}

function sendUnsupportedUploadMediaType(res: Response): void {

  res.status(415).json({ statusCode: 415, message: 'Expected uncompressed multipart/form-data' });
}

function multipartUpload(
  limit: number,
  acceptsPreview: boolean,
  handleFile: multer.StorageEngine['_handleFile'],
) {

  const fields = [{ name: 'file', maxCount: 1 }];

  if (acceptsPreview) {
    fields.push({ name: 'thumbnail', maxCount: 1 });
  }

  return multer({
    defParamCharset: 'utf8',
    limits: { files: fields.length, fields: 0, fileSize: limit + 1 },
    storage: {
      _handleFile: handleFile,
      _removeFile(_req, _file, callback) {

        // The upload owns all of its staging files and releases them together in finally.
        callback(null);
      },
    },
  }).fields(fields);
}

export function receiveFiles(
  request: Request,
  response: Response,
  store: StorePart,
  limit: UploadLimit,
  acceptsPreview: boolean,
) {

  const requestLimit = limit.bytes + MULTIPART_ALLOWANCE;

  return new Promise<void>((resolve, reject) => {

    let received = 0;
    let rejection: PayloadTooLargeException | undefined;

    // Multer normally waits for the entire body on error. Respond while the client can stop.
    function rejectOversize(error = new limit.exception()) {

      if (rejection) {
        return;
      }

      rejection = error;

      request.off('data', countBytes);

      // Discard incoming bytes without resetting the connection carrying the 413.
      request.unpipe();
      request.resume();

      reject(error);
    }

    function countBytes(chunk: Buffer) {

      received += chunk.length;

      if (received > requestLimit) {
        rejectOversize();
      }
    }

    if (Number(request.headers['content-length']) > requestLimit) {
      return rejectOversize();
    }

    const upload = multipartUpload(limit.bytes, acceptsPreview, async (_req, file, callback) => {

      // The chunk that crossed the request limit can also contain the next part.
      if (rejection) {
        return callback(rejection);
      }

      file.stream.once('limit', rejectOversize);

      const part = file.fieldname === 'thumbnail' ? 'preview' : 'original';

      try {

        await store(file.originalname, part, file.stream);

      } catch (error) {

        if (error instanceof PayloadTooLargeException) {
          rejectOversize(error);
        }

        return callback(error);
      }

      callback(null, {});
    });

    request.on('data', countBytes);

    upload(request, response, (error: unknown) => {

      request.off('data', countBytes);

      if (!error) {
        resolve();
      } else if (error instanceof HttpException) {
        reject(error);
      } else if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
        reject(new limit.exception());
      } else {
        reject(new BadRequestException('Invalid upload'));
      }
    });
  });
}
