import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MailtrapClient } from 'mailtrap';

import { MailController } from './mail.controller.js';
import { MailService } from './mail.service.js';

@Module({
  controllers: [MailController],

  providers: [
    {
      provide: MailtrapClient,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new MailtrapClient({
          token: config.getOrThrow<string>('MAILTRAP_API_TOKEN'),
        }),
    },

    MailService,
  ],
})
export class MailModule {}
