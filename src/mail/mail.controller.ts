import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { MailService } from './mail.service.js';
import type { SendSupportEmail, SendSupportEmailResponse } from './send-support-email.schema.js';
import { sendSupportEmailSchema } from './send-support-email.schema.js';

@Controller('mail')
export class MailController {

  constructor(private readonly mail: MailService) {
  }

  @Post()
  @HttpCode(200)
  async sendSupportEmail(
    @Body({ schema: sendSupportEmailSchema }) input: SendSupportEmail,
  ): Promise<SendSupportEmailResponse> {
    await this.mail.sendSupportEmail(input);
    return { sent: true };
  }
}
