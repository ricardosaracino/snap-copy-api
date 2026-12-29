import { BadGatewayException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { MailtrapClient, type SendResponse } from 'mailtrap';
import { inspect } from 'node:util';
import { MailService } from './mail.service.js';

describe('MailService', () => {
  let module: TestingModule | undefined;
  let service: MailService;
  const send = vi.fn<MailtrapClient['send']>();
  const log = vi.fn();
  const accepted: SendResponse = {
    success: true,
    message_ids: ['mailtrap-message-id'],
  };
  const input = {
    from: 'user@example.com',
    subject: 'Upload issue',
    body: 'Please help.',
  };

  beforeEach(async () => {
    send.mockReset().mockResolvedValue(accepted);
    log.mockReset();
    vi.spyOn(Logger.prototype, 'error').mockImplementation(log);
    module = await Test.createTestingModule({
      providers: [
        MailService,
        { provide: MailtrapClient, useValue: { send } },
        {
          provide: ConfigService,
          useValue: new ConfigService({
            MAIL_FROM: 'notifications@example.com',
            MAIL_TO: 'support@example.com',
            MAIL_SUBJECT: 'Snap Copy support request',
          }),
        },
      ],
    }).compile();
    service = module.get(MailService);
  });

  afterEach(async () => {
    await module?.close();
    module = undefined;
    vi.restoreAllMocks();
  });

  it('sends directly through Mailtrap and waits for acceptance', async () => {
    let accept!: (response: SendResponse) => void;
    const acceptance = new Promise<SendResponse>((resolve) => {
      accept = resolve;
    });
    send.mockReturnValueOnce(acceptance);
    let completed = false;
    const delivery = service.sendSupportEmail(input).then(() => {
      completed = true;
    });

    try {
      await Promise.resolve();
      expect(completed).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith({
        from: { email: 'notifications@example.com' },
        to: [{ email: 'support@example.com' }],
        reply_to: { email: input.from },
        subject: 'Snap Copy support request',
        html: expect.stringContaining('<strong>Subject:</strong> Upload issue'),
        text: `From: ${input.from}\nSubject: ${input.subject}\n\n${input.body}`,
      });
    } finally {
      accept(accepted);
    }

    await expect(delivery).resolves.toBeUndefined();
    expect(completed).toBe(true);
    expect(log).not.toHaveBeenCalled();
  });

  it.each([401, 429, 503])('sanitizes a provider %i failure without retrying', async (status) => {
    send.mockRejectedValueOnce(new Error('private provider detail', {
      cause: {
        response: { status, data: 'private message body' },
        config: { headers: { Authorization: 'Bearer private-api-token' } },
      },
    }));

    const error: unknown = await service.sendSupportEmail(input).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(BadGatewayException);
    expect(error).toMatchObject({ message: 'Unable to send support email' });
    expect(inspect(error, { depth: null })).not.toContain('private');
    expect(log.mock.calls).toEqual([
      ['Support email delivery failed', { code: status }],
    ]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([200, 600, 400.1, '401', null])('discards an invalid provider status %s', async (status) => {
    send.mockRejectedValueOnce(new Error('private', { cause: { response: { status } } }));
    await expect(service.sendSupportEmail(input)).rejects.toThrow(BadGatewayException);
    expect(log.mock.calls).toEqual([
      ['Support email delivery failed', { code: undefined }],
    ]);
  });

  it.each([null, {}, { success: 'true' }, { success: false, errors: ['private provider detail'] }])(
    'rejects unconfirmed Mailtrap acceptance %j',
    async response => {
      send.mockResolvedValueOnce(response as unknown as SendResponse);

      await expect(service.sendSupportEmail(input)).rejects.toThrow(BadGatewayException);
      expect(send).toHaveBeenCalledTimes(1);
      expect(log.mock.calls).toEqual([
        ['Support email delivery failed', { code: undefined }],
      ]);
    },
  );
});
