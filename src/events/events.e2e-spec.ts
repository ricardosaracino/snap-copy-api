import type { NestExpressApplication } from '@nestjs/platform-express';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import request from 'supertest';
import { WebSocket } from 'ws';
import { createTestApp } from '../../test/create-test-app.js';

const temp = await realpath(tmpdir());

describe.each(['standard', 'secure'])('%s receive events', mode => {
  let root: string;
  let app: NestExpressApplication;
  let server: Server;
  let url: string;
  const prefix = mode === 'secure' ? '/secure' : '';
  let writer: string;
  let id: string;
  const clients = new Set<WebSocket>();

  beforeEach(async () => {
    root = await mkdtemp(join(temp, 'snap-copy-events-'));
    app = await createTestApp({
      UPLOAD_DIR: join(root, 'standard'),
      SECURE_UPLOAD_DIR: join(root, 'secure'),
    });
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
    url = (await app.getUrl()).replace('http:', 'ws:') + '/events';
    const { body } = await request(server).post('/receive').send({ mode }).expect(201);
    writer = body.writeToken;
    id = body.uuid;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clients.forEach(client => client.terminate());
    clients.clear();
    await app?.close();
    expect(dirname(root)).toBe(temp);
    expect(basename(root)).toMatch(/^snap-copy-events-/);
    await rm(root, { recursive: true, force: true });
  });

  function upload() {
    const filename = prefix ? randomBytes(48).toString('base64url') : 'file.txt';
    return request(server).post(prefix + '/upload/' + id)
      .auth(writer, { type: 'bearer' }).attach('file', randomBytes(80), filename);
  }

  function issue(token = writer, scopeMode = mode) {
    return request(server).post('/event-tickets').auth(token, { type: 'bearer' })
      .send({ kind: 'receive', mode: scopeMode, id });
  }

  async function connect(origin?: string) {
    const client = new WebSocket(url, { origin });
    clients.add(client);
    await once(client, 'open');
    return client;
  }

  async function read(client: WebSocket) {
    const [data] = await once(client, 'message');
    return JSON.parse(data.toString());
  }

  function subscribe(client: WebSocket, ticket: string, sub = 'pc') {
    const reply = read(client);
    client.send(JSON.stringify({ v: 1, type: 'subscribe', ticket, sub }));
    return reply;
  }

  it('restricts the upgrade path and browser origin', async () => {
    for (const [suffix, origin] of [['', 'https://invalid.example'], ['?token=example', 'https://snapcopy.cc']]) {
      const client = new WebSocket(url + suffix, { origin });
      clients.add(client);
      await expect(once(client, 'open')).rejects.toThrow('Unexpected server response');
    }
  });

  it('binds single-use tickets to the transfer, mode and write lifetime', async () => {
    await issue('x'.repeat(43)).expect(401);
    await issue(writer, mode === 'standard' ? 'secure' : 'standard').expect(404);
    await request(server).post('/event-tickets').auth(writer, { type: 'bearer' })
      .send({ kind: 'receive', mode, id, role: 'receiver' }).expect(400);
    const { body } = await issue().expect('Cache-Control', 'no-store').expect(201);
    expect(Object.keys(body).sort()).toEqual(['expiresAt', 'ticket']);
    const client = await connect();
    expect(await subscribe(client, body.ticket)).toEqual({ v: 1, type: 'subscribed', epoch: expect.any(String), sub: 'pc', rev: 0 });
    expect(await subscribe(client, body.ticket)).toEqual({ v: 1, type: 'error', sub: 'pc', code: 'DUPLICATE' });
    expect(await subscribe(client, body.ticket, 'copy')).toEqual({ v: 1, type: 'error', sub: 'copy', code: 'DENIED' });
    const next = await issue().expect(201);
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(next.body.expiresAt) + 1);
    expect(await subscribe(client, next.body.ticket, 'next')).toMatchObject({ type: 'error', code: 'DENIED' });
  });

  it('sends only revision changes, rejects revoked tickets and ends both subscriptions', async () => {
    const client = await connect('https://snapcopy.cc');
    const ticket = (await issue().expect(201)).body.ticket;
    const ack = await subscribe(client, ticket);
    const { epoch } = ack;
    expect(ack).toEqual({ v: 1, type: 'subscribed', epoch: expect.any(String), sub: 'pc', rev: 0 });
    const changed = read(client);
    await upload().expect(200);
    expect(await changed).toEqual({ v: 1, type: 'receive.changed', epoch, sub: 'pc', rev: 1 });

    const sender = await connect();
    const senderTicket = (await issue().expect(201)).body.ticket;
    expect(await subscribe(sender, senderTicket, 'phone')).toEqual({ v: 1, type: 'subscribed', epoch, sub: 'phone', rev: 1 });
    const stale = await issue().expect(201);
    const ended = [read(client), read(sender)];
    await request(server).delete('/receive/' + id).query({ mode }).auth(writer, { type: 'bearer' }).expect(200);
    expect(await Promise.all(ended)).toEqual(['pc', 'phone'].map(sub => ({ v: 1, type: 'scope.ended', epoch, sub, rev: 2 })));
    expect(await subscribe(client, stale.body.ticket)).toMatchObject({ type: 'error', code: 'DENIED' });
    await issue().expect(404);
  });

  it('rejects binary or malformed frames and releases a subscription on unsubscribe', async () => {
    const client = await connect();
    const ticket = (await issue().expect(201)).body.ticket;
    const payload = JSON.stringify({ v: 1, type: 'subscribe', ticket, sub: 'pc' });
    for (const data of [Buffer.from(payload), 'bad', payload.replace('"v":1', '"v":2')]) {
      const invalid = read(client);
      client.send(data);
      expect(await invalid).toEqual({ v: 1, type: 'error', code: 'BAD_FRAME' });
    }
    expect(await subscribe(client, ticket)).toMatchObject({ type: 'subscribed' });
    client.send(JSON.stringify({ v: 1, type: 'unsubscribe', sub: 'pc' }));
    expect(await subscribe(client, ticket)).toMatchObject({ code: 'DENIED' });
    await upload().expect(200);
    expect(await subscribe(client, (await issue()).body.ticket)).toMatchObject({ type: 'subscribed', rev: 1 });
  });

  it('ends both intake subscriptions when the writer deletes the transfer', async () => {
    const pc = await connect();
    const phone = await connect();
    const { epoch } = await subscribe(pc, (await issue().expect(201)).body.ticket);
    await subscribe(phone, (await issue().expect(201)).body.ticket, 'phone');
    const ended = [read(pc), read(phone)];
    await request(server).delete(prefix + '/transfer/' + id)
      .auth(writer, { type: 'bearer' }).expect(204);
    expect(await Promise.all(ended)).toEqual(['pc', 'phone'].map(sub => ({
      v: 1, type: 'scope.ended', epoch, sub, rev: 1,
    })));
    await request(server).get('/receive/' + id).query({ mode })
      .auth(writer, { type: 'bearer' }).expect(404);
    await issue().expect(404);
  });
});
