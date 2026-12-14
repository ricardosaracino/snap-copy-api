import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MulterModule } from '@nestjs/platform-express';

import { ThumbnailModule } from '../thumbnail/thumbnail.module.js';
import { UploadCleanupService } from './upload-cleanup.service.js';
import { UploadController } from './upload.controller.js';
import { UploadService } from './upload.service.js';

@Module({
  imports: [
    ThumbnailModule,

    MulterModule.registerAsync({
      inject: [ConfigService],
      useFactory: UploadService.createMulterOptions,
    }),
  ],

  controllers: [UploadController],

  providers: [UploadService, UploadCleanupService],
})
export class UploadModule {}
