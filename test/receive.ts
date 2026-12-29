import { randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'supertest';
import type { TransferMode } from '../src/transfer/transfer-routes.js';

export async function startReceiving(server: Server, mode: TransferMode) {
  const { body } = await request(server).post('/receive').send({ mode })
    .expect('Cache-Control', 'no-store').expect('X-Content-Type-Options', 'nosniff').expect(201);
  expect(Object.keys(body).sort()).toEqual(['expiresAt', 'serverTime', 'uuid', 'writeToken']);
  expect(body.writeToken).toMatch(/^[a-zA-Z0-9_-]{43}$/);
  expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.parse(body.serverTime));
  return body;
}

export function receiveFilename(prefix: string) {
  return prefix ? randomBytes(48).toString('base64url') : randomUUID() + '.txt';
}

export function uploadToReceiver(server: Server, prefix: string, uuid: string, token: string) {
  return request(server).post(prefix + '/upload/' + uuid)
    .auth(token, { type: 'bearer' }).attach('file', randomBytes(80), receiveFilename(prefix));
}
