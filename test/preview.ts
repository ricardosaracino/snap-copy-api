import type { INestApplication } from '@nestjs/common';
import sharp from 'sharp';
import request from 'supertest';

export async function getStandardPreview(
  app: INestApplication,
  url: string,
  width: number,
  height: number,
) {
  const response = await request(app.getHttpServer())
    .get(url)
    .expect(200)
    .expect('Content-Type', 'image/webp')
    .expect('Content-Disposition', 'inline')
    .expect('Cache-Control', 'no-store');
  expect(response.headers['etag']).toBeUndefined();
  const data = response.body as Buffer;
  expect(await sharp(data).metadata()).toMatchObject({ format: 'webp', width, height });
  return data;
}
