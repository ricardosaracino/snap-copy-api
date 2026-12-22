import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { cleanupErrorCode } from './common/upload-cleanup.js';
import { TransferService } from './transfer/transfer.service.js';

@Injectable()
export class CleanupService {

  private readonly logger = new Logger(CleanupService.name);

  constructor(private readonly transfers: TransferService) {
  }

  @Cron(CronExpression.EVERY_MINUTE, {
    name: 'upload-cleanup',
    waitForCompletion: true,
  })
  async cleanup(): Promise<void> {

    // Keep the scheduler waiting for both modes even if one cannot finish its storage scan.
    const results = await Promise.allSettled([
      this.transfers.standard.cleanup(),
      this.transfers.secure.cleanup(),
    ]);

    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.error('Unable to complete upload cleanup', {
          code: cleanupErrorCode(result.reason),
        });
      }
    }
  }
}
