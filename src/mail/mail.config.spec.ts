import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { MailtrapClient } from 'mailtrap';
import { mailEnvironmentSchema } from './mail.config.js';
import { MailModule } from './mail.module.js';

describe('mail configuration', () => {
  let module: TestingModule | undefined;

  beforeEach(() => {
    vi.stubEnv('MAILTRAP_API_TOKEN', 'test-mailtrap-token');
    vi.stubEnv('MAIL_FROM', 'notifications@example.com');
    vi.stubEnv('MAIL_TO', 'support@example.com');
    vi.stubEnv('MAIL_SUBJECT', undefined);
  });

  afterEach(async () => {
    await module?.close();
    module = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function bootstrapMail() {
    const configModule = await ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: true,
      validationSchema: mailEnvironmentSchema,
    });
    module = await Test.createTestingModule({
      imports: [configModule, MailModule],
    }).compile();
    await module.init();
  }

  it('starts without contacting Mailtrap and defaults the static subject', async () => {
    const send = vi
      .spyOn(MailtrapClient.prototype, 'send')
      .mockRejectedValue(new Error('Startup must not send mail'));
    vi.stubEnv('PORT', '4321');
    await bootstrapMail();
    const app = module!;

    const client = app.get(MailtrapClient);
    expect(client).toBeInstanceOf(MailtrapClient);
    expect(app.get(MailtrapClient)).toBe(client);
    expect(app.get(ConfigService).get('MAIL_SUBJECT')).toBe(
      'Snap Copy support request',
    );
    expect(app.get(ConfigService).get('PORT')).toBe('4321');
    expect(send).not.toHaveBeenCalled();
  });

  it('trims the token and accepts a configured static subject', async () => {
    vi.stubEnv('MAILTRAP_API_TOKEN', '  test-mailtrap-token  ');
    vi.stubEnv('MAIL_SUBJECT', 'Support inbox');
    await bootstrapMail();
    const app = module!;
    expect(app.get(ConfigService).get('MAIL_SUBJECT')).toBe('Support inbox');
    expect(app.get(ConfigService).get('MAILTRAP_API_TOKEN')).toBe(
      'test-mailtrap-token',
    );
  });

  it.each(['MAILTRAP_API_TOKEN', 'MAIL_FROM', 'MAIL_TO'])(
    'refuses to start without %s',
    async (key) => {
      vi.stubEnv(key, undefined);
      await expect(bootstrapMail()).rejects.toThrow(key);
    },
  );

  it.each([
    ['MAILTRAP_API_TOKEN', ''],
    ['MAILTRAP_API_TOKEN', '   '],
    ['MAIL_FROM', ''],
    ['MAIL_FROM', 'not-an-email'],
    ['MAIL_TO', 'not-an-email'],
    ['MAIL_TO', 'first@example.com,second@example.com'],
    ['MAIL_SUBJECT', '   '],
    ['MAIL_SUBJECT', '\rSupport'],
    ['MAIL_SUBJECT', 'Support\n'],
    ['MAIL_SUBJECT', 'Support\r\nBcc: other@example.com'],
  ])('refuses to start with invalid %s (%s)', async (key, value) => {
    vi.stubEnv(key, value);
    await expect(bootstrapMail()).rejects.toThrow(key);
  });

  it('rejects NUL in the subject schema', () => {
    // process.env truncates NUL-containing values on Windows.
    expect(
      mailEnvironmentSchema.shape.MAIL_SUBJECT.safeParse('Support\0request')
        .success,
    ).toBe(false);
  });

  it('does not expose the token in configuration errors', async () => {
    const secret = 'private-mailtrap-token';
    vi.stubEnv('MAILTRAP_API_TOKEN', secret);
    vi.stubEnv('MAIL_FROM', 'not-an-email');

    await expect(bootstrapMail()).rejects.toThrow('MAIL_FROM');
    await expect(bootstrapMail()).rejects.not.toThrow(secret);
  });
});
