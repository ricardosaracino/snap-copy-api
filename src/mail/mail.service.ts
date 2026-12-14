import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MailtrapClient } from 'mailtrap';

import type { SendSupportEmail } from './send-support-email.schema.js';

@Injectable()
export class MailService {

  private readonly logger = new Logger(MailService.name);

  private readonly from: string;

  private readonly to: string;

  private readonly subject: string;

  constructor(
    private readonly client: MailtrapClient,
    config: ConfigService,
  ) {

    this.from = config.getOrThrow<string>('MAIL_FROM');
    this.to = config.getOrThrow<string>('MAIL_TO');
    this.subject = config.getOrThrow<string>('MAIL_SUBJECT');
  }

  async sendSupportEmail({ from, subject, body }: SendSupportEmail): Promise<void> {

    const html = `
          <div style="font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.5;">
            <p><strong>From:</strong> ${escapeHtml(from)}</p>
            <p><strong>Subject:</strong> ${escapeHtml(subject)}</p>
            <div style="white-space: pre-wrap;">${escapeHtml(body).replace(/\r\n|\r|\n/g, '<br/>')}</div>
          </div>`;

    let code: number | undefined;

    try {

      // Only an explicit boolean true confirms acceptance by the provider.
      const response: { success?: unknown } = await this.client.send({
        from: { email: this.from },
        to: [{ email: this.to }],
        reply_to: { email: from },
        subject: this.subject,
        html,
        text: `From: ${from}\nSubject: ${subject}\n\n${body}`,
      });

      if (response?.success === true) {
        return;
      }

    } catch (error: unknown) {

      // SDK errors can include the token and message in their cause. Keep only status.
      code = providerStatus(error);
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
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function providerStatus(error: unknown): number | undefined {

  // Mailtrap wraps the HTTP error in Error.cause.
  if (!(error instanceof Error) || !error.cause || typeof error.cause !== 'object') {
    return undefined;
  }

  if (!('response' in error.cause)) {
    return undefined;
  }

  const response = error.cause.response;

  if (!response || typeof response !== 'object' || !('status' in response)) {
    return undefined;
  }

  const status = response.status;

  return typeof status === 'number' && Number.isInteger(status) && status >= 300 && status <= 599
    ? status
    : undefined;
}
