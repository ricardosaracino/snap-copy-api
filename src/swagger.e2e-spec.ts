import type { NestExpressApplication } from '@nestjs/platform-express';
import { readFile } from 'node:fs/promises';
import request from 'supertest';
import { closeTestApp, createTransferTestApp } from '../test/create-test-app.js';
import { createTestDirectory } from '../test/temp-directory.js';

describe('API documentation', () => {
  let root: string;
  let app: NestExpressApplication;

  beforeAll(async () => {
    root = await createTestDirectory('swagger');
    app = await createTransferTestApp(root);
  });

  afterAll(async () => {
    await closeTestApp(app, root);
  });

  it('serves the checked-in YAML byte for byte', async () => {
    const expected = await readFile(new URL('../openapi.yaml', import.meta.url));
    const response = await fetch(new URL('/openapi.yaml', await app.getUrl()));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^application\/yaml\b/);
    expect(Buffer.from(await response.arrayBuffer()).equals(expected)).toBe(true);
  });

  it('loads local Swagger assets and keeps interactive requests on the current API', async () => {
    const server = request(app.getHttpServer());
    const { text } = await server.get('/docs').expect(200).expect('Content-Type', /text\/html/)
      .expect('Content-Security-Policy', /default-src 'self'/);
    expect(text).toContain('Snap Copy API | Swagger UI');
    for (const asset of ['swagger-ui.css', 'swagger-ui-bundle.js', 'swagger-ui-standalone-preset.js']) {
      expect(text).toContain('./docs/' + asset);
      await server.head('/docs/' + asset).expect(200);
    }
    expect(text).toContain('./docs/swagger-ui-init.js');
    const init = await server.get('/docs/swagger-ui-init.js').expect(200).expect('Content-Type', /javascript/);
    expect(init.text).toContain('"getEnvironment"');
    expect(init.text).toMatch(/"url":\s*"\."/);
    expect(init.text).toMatch(/"persistAuthorization":\s*false/);
    expect(init.text).toMatch(/"queryConfigEnabled":\s*false/);
    expect(init.text).toMatch(/"validatorUrl":\s*null/);
    expect(init.text).not.toContain('http://localhost:3000');
  });

  it.each(['/docs/', '/docs/index.html'])('keeps the proxy prefix when normalizing %s', async path => {
    const { headers } = await request(app.getHttpServer()).get(path).expect(308);
    const url = new URL(headers['location'], 'https://example.com/api/v2' + path);
    expect(url.href).toBe('https://example.com/api/v2/docs');
  });

  it.each(['/docs', '/openapi.yaml'])('rejects a body on GET %s', async path => {
    await request(app.getHttpServer()).get(path).send('extra').expect(400);
  });

  it.each(['/docs-json', '/docs-yaml'])('does not expose a duplicate specification at %s', async path => {
    await request(app.getHttpServer()).get(path).expect(404);
  });
});
