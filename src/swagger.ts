import type { NestExpressApplication } from '@nestjs/platform-express';
import { type OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { requireEmptyBody } from './common/request-body.js';

// npm run build packages the contract beside the server. Nest watch and Vitest use the source.
const asset = new URL('./openapi.yaml', import.meta.url);

const yaml = readFileSync(existsSync(asset) ? asset : new URL('../openapi.yaml', asset), 'utf8');

const document: OpenAPIObject = parse(yaml);

const contentSecurityPolicy = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join('; ');

export function configureSwagger(app: NestExpressApplication): void {

  const server = app.getHttpAdapter().getInstance();

  server.use(['/docs', '/openapi.yaml'], requireEmptyBody, (_req, res, next) => {

    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', contentSecurityPolicy);

    next();
  });

  server.get('/openapi.yaml', (_req, res) => {

    res.type('application/yaml').send(yaml);
  });

  // Keep relative requests beside /docs even when a proxy strips the public API prefix.
  server.get(/^\/docs\/(?:index\.html)?$/i, (_req, res) => {

    res.redirect(308, '../docs');
  });

  SwaggerModule.setup(
    '/docs',
    app,
    { ...document, servers: [{ url: '.', description: 'Current API server' }] },
    {
      raw: false,
      customSiteTitle: 'Snap Copy API | Swagger UI',
      swaggerUrl: './openapi.yaml',
      swaggerOptions: {
        filter: true,
        persistAuthorization: false,
        queryConfigEnabled: false,
        validatorUrl: null,
      },
    },
  );
}
