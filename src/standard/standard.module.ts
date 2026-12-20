import { Module } from '@nestjs/common';
import { ThumbnailService } from '../thumbnail/thumbnail.service.js';
import { VideoFrameService } from '../thumbnail/video-frame.service.js';
import { TransferModule } from '../transfer/transfer.module.js';
import { StandardController } from './standard.controller.js';

@Module({
  imports: [TransferModule],
  controllers: [StandardController],
  providers: [ThumbnailService, VideoFrameService],
})
export class StandardModule {
}
