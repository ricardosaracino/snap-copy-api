import { BadRequestException, Module, StandardSchemaValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_PIPE } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';

import { DownloadModule } from './download/download.module.js';
import { mailEnvironmentSchema } from './mail/mail.config.js';
import { MailModule } from './mail/mail.module.js';
import { UploadModule } from './upload/upload.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validationSchema: mailEnvironmentSchema,
    }),
    ScheduleModule.forRoot(),

    UploadModule,
    DownloadModule,
    MailModule,
  ],

  providers: [
    {
      provide: APP_PIPE,
      useFactory: () =>
        new StandardSchemaValidationPipe({
          exceptionFactory: (issues) =>
            new BadRequestException(
              issues
                .map((issue) => {

                  const path = issue.path
                    ?.map((part) => String(typeof part === 'object' ? part.key : part))
                    .join('.');

                  return path ? `${path}: ${issue.message}` : issue.message;
                })
                .join('; '),
            ),
        }),
    },
  ],
})
export class AppModule {}
