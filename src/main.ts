import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';

import { AppModule } from './app.module.js';

async function bootstrap() {

  const app = await NestFactory.create(AppModule);

  app.enableShutdownHooks();

  await app.listen(Number(app.get(ConfigService).get('PORT', 3000)));
}

await bootstrap();
