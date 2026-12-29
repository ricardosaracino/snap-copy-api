import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MailtrapClient } from 'mailtrap';
import { z } from 'zod';
import type { SendSupportEmail } from './send-support-email.schema.js';

const providerAcceptance = z.object({ success: z.literal(true) });

const providerFailure = z.object({ response: z.object({ status: z.int().min(300).max(599) }) });

@Injectable()
export class MailService {

  private readonly logger = new Logger(MailService.name);

  private readonly headers;

  constructor(
    private readonly client: MailtrapClient,
    config: ConfigService,
  ) {

    this.headers = {
      from: { email: config.getOrThrow<string>('MAIL_FROM') },
      to: [{ email: config.getOrThrow<string>('MAIL_TO') }],
      subject: config.getOrThrow<string>('MAIL_SUBJECT'),
    };
  }

  async sendSupportEmail({ from, subject, body }: SendSupportEmail): Promise<void> {

    const message = escapeHtml(body).replace(/\r\n|\r|\n/g, '<br/>');

    const html = `
      <div style="font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.5;">
        <p><strong>From:</strong> ${escapeHtml(from)}</p>
        <p><strong>Subject:</strong> ${escapeHtml(subject)}</p>
        <div style="white-space: pre-wrap;">${message}</div>
      </div>`;

    let code: number | undefined;

    try {

      // Only an explicit boolean true confirms acceptance by the provider.
      const response = await this.client.send({
        ...this.headers,
        reply_to: { email: from },
        html,
        text: `From: ${from}\nSubject: ${subject}\n\n${body}`,
      });

      if (providerAcceptance.safeParse(response).success) {
        return;
      }

    } catch (error: unknown) {

      // SDK errors can include the token and message in their cause. Keep only status.
      if (error instanceof Error) {
        code = providerFailure.safeParse(error.cause).data?.response.status;
      }
    }

    this.logger.error('Support email delivery failed', { code });

    throw new BadGatewayException('Unable to send support email');
  }
}

function escapeHtml(value: string): string {

  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/["']/g, (quote) => (quote === '"' ? '&quot;' : '&#39;'));
}
