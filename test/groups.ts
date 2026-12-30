import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { FileResponse } from '../src/common/file.dto.js';

export const groupId = '00000000-0000-4000-8000-000000000001';
export const otherId = '00000000-0000-4000-8000-000000000002';

const senders = new WeakMap<INestApplication, Map<string, Promise<string>>>();

export const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const missingFileUuid = '84151d7a-37e0-47f3-8d51-3e9307236049';

export const invalidFileUuids = [
  'sample.txt',
  'c2FtcGxlLnR4dA',
  'c2FtcGxlLnR4dA==',
  '00000000-0000-1000-8000-000000000001',
  '../outside.txt',
  '..\\outside.txt',
  missingFileUuid.toUpperCase(),
  missingFileUuid.replaceAll('-', ''),
  missingFileUuid.slice(1),
  missingFileUuid + '0',
];

export function listItem(uuid: string, filename: string, size: number, expiresAt: string = expect.any(String)) {
  return {
    uuid,
    filename,
    size,
    expiresAt,
    thumbnailUrl: null,
    thumbnailLargeUrl: null,
  };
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
  const response = await request(app.getHttpServer())
    .post(`/upload/${uuid}`)
    .set('Authorization', await sender(app, uuid))
    .attach('file', contents, contentType ? { filename, contentType } : filename)
    .expect(200);
  expect(response.body).toMatchObject({
    uuid: expect.stringMatching(uuidV4), filename, size: contents.length, expiresAt: expect.any(String),
  });
  return response.body.uuid as string;
}

export async function listStandard(app: INestApplication, uuid: string): Promise<FileResponse[]> {
  const response = await request(app.getHttpServer()).get(`/download/${uuid}`).expect(200);
  return response.body.files;
}
