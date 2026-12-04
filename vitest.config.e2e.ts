import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.e2e-spec.ts'],
    env: {
      MAILTRAP_API_TOKEN: 'test-mailtrap-token',
      MAIL_FROM: 'notifications@example.com',
      MAIL_TO: 'support@example.com',
      MAIL_SUBJECT: 'Snap Copy support request',
    },
  },
});
