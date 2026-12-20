import { Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { TransferService } from './transfer/transfer.service.js';

@Injectable()
export class CleanupService {

  constructor(private readonly transfers: TransferService) {
  }

  @Cron(CronExpression.EVERY_MINUTE, {
    name: 'upload-cleanup',
    waitForCompletion: true,
  })
  async cleanup(): Promise<void> {

    await Promise.all([this.transfers.standard.cleanup(), this.transfers.secure.cleanup()]);
  }
}
