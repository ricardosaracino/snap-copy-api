import { Module } from '@nestjs/common';

import { ThumbnailController } from './thumbnail.controller.js';
import { ThumbnailService } from './thumbnail.service.js';
import { VideoFrameService } from './video-frame.service.js';

@Module({
  controllers: [ThumbnailController],

  providers: [ThumbnailService, VideoFrameService],

  exports: [ThumbnailService],
})
export class ThumbnailModule {}
