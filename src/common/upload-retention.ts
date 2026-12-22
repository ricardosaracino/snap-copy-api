import { NotFoundException } from '@nestjs/common';
import type { Stats } from 'node:fs';
import type { Readable } from 'node:stream';

export function retentionStartMs(metadata: Pick<Stats, 'mtimeMs'>): number {

  // Publication stamps the original's modification time. Reads and renewals leave it alone.
  return Math.ceil(metadata.mtimeMs);
}

export function fileExpiryMs(metadata: Pick<Stats, 'mtimeMs'>, retentionMs: number): number {

  return retentionStartMs(metadata) + retentionMs;
}

export function checkFileExpiry(
  original: Pick<Stats, 'mtimeMs'>,
  retentionMs: number,
  stream?: Readable,
) {

  if (fileExpiryMs(original, retentionMs) <= Date.now()) {
    stream?.destroy();

    throw new NotFoundException('File not found');
  }
}
