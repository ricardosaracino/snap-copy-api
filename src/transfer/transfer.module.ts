import { Module } from '@nestjs/common';
import { EnvironmentController } from './environment.controller.js';
import { TransferService } from './transfer.service.js';

@Module({
  controllers: [EnvironmentController],
  providers: [TransferService],
  exports: [TransferService],
})
export class TransferModule {
}
