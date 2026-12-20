import { type ArgumentsHost, Catch, PayloadTooLargeException } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Request, Response } from 'express';

const DRAIN_IDLE_TIMEOUT_MS = 2_000;

@Catch(PayloadTooLargeException)
export class UploadTooLargeFilter extends BaseExceptionFilter<PayloadTooLargeException> {

  override catch(error: PayloadTooLargeException, host: ArgumentsHost): void {

    const http = host.switchToHttp();

    const request = http.getRequest<Request>();

    const response = http.getResponse<Response>();

    if (request.complete || response.shouldKeepAlive) {
      return super.catch(error, host);
    }

    // With Connection: close, ending the response resets proxies still forwarding the body.
    // Send the 413 now. Finish the last chunk when the sender finishes or stops writing.
    response.status(error.getStatus()).type('json').write(JSON.stringify(error.getResponse()));

    const finish = () => response.end();

    request.once('end', finish);

    response.setTimeout(DRAIN_IDLE_TIMEOUT_MS, finish);
  }
}
