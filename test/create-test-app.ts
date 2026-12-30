import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { MailtrapClient } from 'mailtrap';
import { join } from 'node:path';
import { AppModule } from '../src/app.module.js';
import { configureHttp } from '../src/configure-http.js';
import { databasePath } from './database.js';
import { removeTestDirectory } from './temp-directory.js';

export interface TestSettings {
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
    .useValue(new ConfigService({ ...settings, DATABASE_PATH: databasePath }))
    .overrideProvider(MailtrapClient)
    .useValue({ send })
    .compile();
  const app = module.createNestApplication<NestExpressApplication>();
  configureHttp(app);
  await app.init();
  return app;
}

export async function createTransferTestApp(root: string, settings: Partial<TestSettings> = {}) {
  const app = await createTestApp({
    UPLOAD_DIR: join(root, 'standard'),
    SECURE_UPLOAD_DIR: join(root, 'secure'),
    ...settings,
  });
  try {
    await app.listen(0, '127.0.0.1');
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}

export async function closeTestApp(
  instance: INestApplication | Promise<INestApplication> | undefined,
  root: string,
) {
  try {
    const app = await instance;
    await app?.close();
  } finally {
    await removeTestDirectory(root);
  }
}
