import { Module } from '@nestjs/common';

import { ThumbnailModule } from '../thumbnail/thumbnail.module.js';
import { DownloadController } from './download.controller.js';
import { DownloadService } from './download.service.js';

@Module({
  imports: [ThumbnailModule],

  controllers: [DownloadController],

  providers: [DownloadService],
})
export class DownloadModule {}
