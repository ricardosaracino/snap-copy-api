import { BadRequestException, Module, StandardSchemaValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_PIPE } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { z } from 'zod';
import { appEnvironmentSchema } from './app.config.js';
import { CleanupService } from './cleanup.service.js';
import { MailModule } from './mail/mail.module.js';
import { SecureModule } from './secure/secure.module.js';
import { StandardModule } from './standard/standard.module.js';
import { TransferModule } from './transfer/transfer.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validationSchema: appEnvironmentSchema,
    }),
    ScheduleModule.forRoot(),
    ThrottlerModule.forRoot({ throttlers: [{ ttl: 60_000, limit: 30 }] }),
    TransferModule,
    StandardModule,
    SecureModule,
    MailModule,
  ],
  providers: [
    CleanupService,
    {
      provide: APP_PIPE,
      useFactory: () =>
        new StandardSchemaValidationPipe({
          exceptionFactory: (issues) => new BadRequestException(z.prettifyError({ issues })),
        }),
    },
  ],
})
export class AppModule {
}
