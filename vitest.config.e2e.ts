import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

const root = join(tmpdir(), 'snap-copy-e2e-' + randomUUID());

export default defineConfig({
  test: {
    globals: true,
    include: ['src/**/*.e2e-spec.ts'],
    env: {
      PORT: '0',
      UPLOAD_DIR: join(root, 'uploads'),
      UPLOAD_RETENTION_MINUTES: '60',
      SECURE_UPLOAD_DIR: join(root, 'secure'),
      MAX_STORAGE_BYTES: '10737418240',
      MAX_FILE_BYTES: '100000000',
      MAX_FILES_PER_TRANSFER: '1000',
      MAX_TRANSFER_BYTES: '1073741824',
      MAX_CONCURRENT_UPLOADS: '16',
      MAX_ACTIVE_TRANSFERS: '10000',
      WEB_ROOT: join(root, 'public'),
      MAILTRAP_API_TOKEN: 'test-mailtrap-token',
      MAIL_FROM: 'notifications@example.com',
      MAIL_TO: 'support@example.com',
      MAIL_SUBJECT: 'Snap Copy support request',
    },
  },
});
