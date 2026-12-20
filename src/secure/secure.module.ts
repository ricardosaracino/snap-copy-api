import { Module } from '@nestjs/common';
import { TransferModule } from '../transfer/transfer.module.js';
import { SecureController } from './secure.controller.js';
import { SecureService } from './secure.service.js';

@Module({
  imports: [TransferModule],
  controllers: [SecureController],
  providers: [SecureService],
})
export class SecureModule {
}
