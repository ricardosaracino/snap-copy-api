import { NotFoundException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Stats } from 'node:fs';
import type { Readable } from 'node:stream';
import { streamRegularFile } from './file-system.js';

export function retentionStartMs(metadata: Pick<Stats, 'mtimeMs'>): number {

  // Publication stamps the original's modification time. Reads and renewals leave it alone.
  return Math.ceil(metadata.mtimeMs);
}

export function fileExpiryMs(metadata: Pick<Stats, 'mtimeMs'>, retentionMs: number): number {

  return retentionStartMs(metadata) + retentionMs;
}

export async function openOriginal(path: string, retentionMs: number, minimumBytes = 0) {

  const file = await streamRegularFile(path, minimumBytes);

  checkFileExpiry(file, retentionMs, file.stream);

  return file;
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

export function uploadRetentionMs(config: ConfigService): number {

  const retentionMinutes = Number(config.get('UPLOAD_RETENTION_MINUTES', 60));

  const retentionMs = retentionMinutes * 60_000;

  if (
    !Number.isSafeInteger(retentionMinutes) ||
    retentionMinutes <= 0 ||
    !Number.isSafeInteger(retentionMs) ||
    !Number.isFinite(new Date(Date.now() + retentionMs).getTime())
  ) {
    throw new Error('UPLOAD_RETENTION_MINUTES must be a positive integer with a valid expiry date');
  }

  return retentionMs;
}
