import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';

import { lstat, readdir, realpath, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { isMissing } from '../common/file-system.js';
import { uploadRoot } from '../common/storage-name.js';

@Injectable()
export class UploadCleanupService {

  private readonly logger = new Logger(UploadCleanupService.name);

  private readonly root: string;

  private readonly retentionMs: number;

  constructor(config: ConfigService) {

    this.root = uploadRoot(config);

    const retentionMinutes = Number(config.get('UPLOAD_RETENTION_MINUTES', 60));

    const retentionMs = retentionMinutes * 60_000;

    if (
      !Number.isSafeInteger(retentionMinutes) ||
      retentionMinutes <= 0 ||
      !Number.isSafeInteger(retentionMs)
    ) {
      throw new Error('UPLOAD_RETENTION_MINUTES must be a positive integer');
    }

    this.retentionMs = retentionMs;
  }

  @Cron(CronExpression.EVERY_MINUTE, {
    name: 'upload-cleanup',
    waitForCompletion: true,
  })
  async cleanup(): Promise<void> {

    await this.cleanEntry(this.root, Date.now() - this.retentionMs);
  }

  private async cleanEntry(path: string, cutoff: number): Promise<void> {

    try {

      const metadata = await lstat(path);

      if (metadata.isSymbolicLink()) {
        return;
      }

      const isRoot = path === this.root;

      // lstat alone misses links in the upload root's parent directories.
      if (isRoot && relative(path, await realpath(path)) !== '') {
        return;
      }

      if (!isRoot && metadata.mtimeMs <= cutoff) {
        // An expired directory includes all its contents, even newer descendants.
        await rm(path, { recursive: metadata.isDirectory(), force: true });
      } else if (metadata.isDirectory()) {
        for (const name of await readdir(path)) {
          await this.cleanEntry(join(path, name), cutoff);
        }
      }

    } catch (error) {

      if (!isMissing(error)) {
        this.logger.error('Unable to clean upload path', { path, error });
      }
    }
  }
}
