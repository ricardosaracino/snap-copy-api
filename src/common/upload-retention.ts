import type { ConfigService } from '@nestjs/config';

import type { Stats } from 'node:fs';

export function retentionStartMs(metadata: Stats): number {

  // Folders age from their last change. Some filesystems report zero for unknown birth times.
  return metadata.isFile() && metadata.birthtimeMs > 0 ? metadata.birthtimeMs : metadata.mtimeMs;
}

export function uploadRetentionMs(config: ConfigService): number {

  const retentionMinutes = Number(config.get('UPLOAD_RETENTION_MINUTES', 60));

  const retentionMs = retentionMinutes * 60_000;

  if (
    !Number.isSafeInteger(retentionMinutes) ||
    retentionMinutes <= 0 ||
    !Number.isSafeInteger(retentionMs)
  ) {
    throw new Error('UPLOAD_RETENTION_MINUTES must be a positive integer');
  }

  return retentionMs;
}
