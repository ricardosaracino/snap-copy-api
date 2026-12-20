import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
  UseInterceptors,
} from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { tap } from 'rxjs';
import type { TransferMode } from './transfer-routes.js';
import { TransferService } from './transfer.service.js';

// Set these before body parsing and guards so rejected requests have the same protections.
export function transferResponseHeaders(_req: Request, res: Response, next: NextFunction) {

  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');

  next();
}

export function TransferHeaders(mode: TransferMode) {

  @Injectable()
  class TransferHeadersInterceptor implements NestInterceptor {

    constructor(private readonly transfers: TransferService) {
    }

    intercept(context: ExecutionContext, next: CallHandler) {

      const http = context.switchToHttp();

      const { uuid } = http.getRequest<Request<{ uuid: string }>>().params;

      const response = http.getResponse<Response>();

      return next.handle().pipe(
        tap(() => {

          // Read the deadline after any renewal. Deleting the transfer leaves no deadline.
          const deadline = this.transfers[mode].deadline(uuid);

          if (deadline) {
            response.set('Transfer-Expires-At', deadline);
            response.append('Access-Control-Expose-Headers', 'Transfer-Expires-At, Date');
          }
        }),
      );
    }
  }

  return UseInterceptors(TransferHeadersInterceptor);
}
