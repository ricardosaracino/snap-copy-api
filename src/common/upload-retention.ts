import { NotFoundException } from '@nestjs/common';
import type { Readable } from 'node:stream';

export function checkFileExpiry(expiresAt: number, stream?: Readable) {

  if (expiresAt <= Date.now()) {
    stream?.destroy();

    throw new NotFoundException('File not found');
  }
}
