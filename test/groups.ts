import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

export const groupId = '00000000-0000-4000-8000-000000000001';
export const otherId = '00000000-0000-4000-8000-000000000002';

const senders = new WeakMap<INestApplication, Map<string, Promise<string>>>();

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
