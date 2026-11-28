import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { readdir, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isMissing } from '../common/file-system.js';

@Injectable()
export class UploadCleanupService {

  private readonly logger = new Logger(UploadCleanupService.name);
  private readonly root: string;
  private readonly retentionMs: number;

  constructor(config: ConfigService) {

    this.root = resolve(config.get<string>('UPLOAD_DIR', './uploads'));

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
    // Only entries beneath the storage root are eligible for deletion.
    await this.cleanDirectory(this.root, Date.now() - this.retentionMs);
  }

  private async cleanDirectory(
    directory: string,
    cutoff: number,
  ): Promise<void> {

    const entries = await readdir(directory).catch((error: unknown) =>
      this.logError(directory, error),
    );

    if (!entries) {
      return;
    }

    for (const entry of entries) {
      const path = join(directory, entry);
      await this.cleanEntry(path, cutoff).catch((error: unknown) =>
        this.logError(path, error),
      );
    }
  }

  private async cleanEntry(path: string, cutoff: number): Promise<void> {

    const metadata = await stat(path);

    if (metadata.mtimeMs <= cutoff) {
      // An expired directory includes all its contents, even newer descendants.
      await rm(path, { recursive: metadata.isDirectory(), force: true });
      return;
    }

    if (metadata.isDirectory()) {
      await this.cleanDirectory(path, cutoff);
    }
  }

  private logError(path: string, error: unknown): undefined {

    if (!isMissing(error)) {
      this.logger.error('Unable to clean upload path', { path, error });
    }

    return undefined;
  }
}
