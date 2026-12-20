import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { MailtrapClient } from 'mailtrap';
import { AppModule } from '../src/app.module.js';
import { configureHttp } from '../src/configure-http.js';

interface TestSettings {
  UPLOAD_DIR: string;
  SECURE_UPLOAD_DIR?: string;
  UPLOAD_RETENTION_MINUTES?: number;
  MAX_FILE_BYTES?: number;
  MAX_FILES_PER_TRANSFER?: number;
  MAX_TRANSFER_BYTES?: number;
  MAX_STORAGE_BYTES?: number;
  MAX_CONCURRENT_UPLOADS?: number;
  MAX_ACTIVE_TRANSFERS?: number;
  FFMPEG_PATH?: string;
}

export async function createTestApp(settings: TestSettings, send?: MailtrapClient['send']) {
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ConfigService)
    .useValue(new ConfigService(settings))
    .overrideProvider(MailtrapClient)
    .useValue({ send })
    .compile();
  const app = module.createNestApplication<NestExpressApplication>();
  configureHttp(app);
  await app.init();
  return app;
}
