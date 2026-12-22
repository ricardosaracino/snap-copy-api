import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { FileResponse } from '../src/common/file.dto.js';

export const groupId = '00000000-0000-4000-8000-000000000001';
export const otherId = '00000000-0000-4000-8000-000000000002';

const senders = new WeakMap<INestApplication, Map<string, Promise<string>>>();

// Keep expected file slugs independent of the server's validation and length checks.
export function encode(name: string): string {
  return Buffer.from(name, 'utf8').toString('base64url');
}

export function sender(app: INestApplication, uuid: string): Promise<string> {
  const tokens = senders.get(app) ?? new Map<string, Promise<string>>();
  senders.set(app, tokens);
  let token = tokens.get(uuid);
  if (!token) {
    token = request(app.getHttpServer()).put('/transfer/' + uuid).expect(201)
      .then(({ body }) => 'Bearer ' + body.writeToken);
    tokens.set(uuid, token);
  }
  return token;
}

export async function uploadStandard(
  app: INestApplication,
  uuid: string,
  filename: string,
  contents: Buffer,
  contentType?: string,
) {
  const slug = encode(filename);
  const response = await request(app.getHttpServer())
    .post(`/upload/${encodeURIComponent(uuid)}`)
    .set('Authorization', await sender(app, uuid))
    .attach('file', contents, contentType ? { filename, contentType } : filename)
    .expect(200);
  expect(response.body).toMatchObject({
    slug, filename, size: contents.length, expiresAt: expect.any(String),
  });
  return slug;
}

export async function listStandard(app: INestApplication, uuid: string): Promise<FileResponse[]> {
  const response = await request(app.getHttpServer()).get(`/download/${uuid}`).expect(200);
  return response.body.files;
}
