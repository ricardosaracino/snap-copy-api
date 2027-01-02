import type { NestExpressApplication } from '@nestjs/platform-express';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import request from 'supertest';
import { WebSocket } from 'ws';
import { closeTestApp, createTransferTestApp } from '../../test/create-test-app.js';
import { createSender } from '../../test/groups.js';
import { startReceiving, uploadToReceiver } from '../../test/receive.js';
import { createTestDirectory } from '../../test/temp-directory.js';

describe.each(['standard', 'secure'] as const)('%s transfer events', mode => {
  let root: string;
  let app: NestExpressApplication;
  let server: Server;
  let url: string;
  const prefix = mode === 'secure' ? '/secure' : '';
  let writer: string;
  let id: string;
  const clients = new Set<WebSocket>();

  beforeEach(async () => {
    root = await createTestDirectory('events');
    app = await createTransferTestApp(root);
    server = app.getHttpServer();
    url = (await app.getUrl()).replace('http:', 'ws:') + '/events';
    const body = await startReceiving(server, mode);
    writer = body.writeToken;
    id = body.uuid;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clients.forEach(client => client.terminate());
    clients.clear();
    await closeTestApp(app, root);
  });

  function issue(token = writer, scopeMode = mode) {
    return request(server).post('/event-tickets').auth(token, { type: 'bearer' })
      .send({ kind: 'receive', mode: scopeMode, id });
  }

  async function senderTicket(uuid: string, kind: 'transfer' | 'receipt', token?: string) {
    const send = request(server).post('/event-tickets').send({ kind, mode, id: uuid });
    if (token) {
      send.auth(token, { type: 'bearer' });
    }
    return (await send.expect(201)).body.ticket;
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
    await uploadToReceiver(server, prefix, id, writer).expect(200);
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

  it('invalidates the private snapshot on deletion without a separate listing subscription', async () => {
    const { body } = await request(server).get('/receive/' + id).query({ mode })
      .auth(writer, { type: 'bearer' }).expect(200);
    const client = await connect();
    await subscribe(client, await senderTicket(id, 'receipt', body.receiptToken));
    const added = read(client);
    const { body: file } = await uploadToReceiver(server, prefix, id, writer).expect(200);
    expect(await added).toMatchObject({ type: 'receipt.changed', rev: 1 });
    const removed = read(client);
    await request(server).delete(prefix + '/upload/' + id + '/' + file.uuid)
      .auth(writer, { type: 'bearer' }).expect(204);
    expect(await removed).toMatchObject({ type: 'receipt.changed', rev: 2 });
    const status = await request(server).get(prefix + '/transfer/' + id + '/status')
      .auth(body.receiptToken, { type: 'bearer' }).expect(200);
    expect(status.body).toMatchObject({ files: [], receipts: [] });
  });

  it('refreshes the QR sender on confirmation and ends private events on stop', async () => {
    const receive = '/receive/' + id;
    const { body } = await request(server).get(receive).query({ mode }).auth(writer, { type: 'bearer' }).expect(200);
    const phone = await connect();
    const receipts = () => senderTicket(id, 'receipt', body.receiptToken);
    await request(server).post('/event-tickets').auth(writer, { type: 'bearer' })
      .send({ kind: 'receipt', id, mode }).expect(401);
    await subscribe(phone, await receipts());
    const added = read(phone);
    const { body: file } = await uploadToReceiver(server, prefix, id, writer).expect(200);
    expect(await added).toMatchObject({ type: 'receipt.changed', rev: 1 });
    const download = await request(server).get(prefix + '/download/' + id + '/' + file.uuid).expect(200);
    const saved = read(phone);
    await request(server).post(prefix + '/transfer/' + id + '/claim/' + file.uuid + '/confirm')
      .set('X-Snap-Copy-Claim', download.headers['x-snap-copy-claim']).expect(200);
    expect(await saved).toMatchObject({ type: 'receipt.changed', rev: 2 });
    const stale = await receipts();
    const ended = read(phone);
    await request(server).delete(receive).query({ mode }).auth(writer, { type: 'bearer' }).expect(200);
    expect(await ended).toMatchObject({ type: 'scope.ended' });
    expect(await subscribe(phone, stale)).toMatchObject({ code: 'DENIED' });
  });

  it('separates receipt and listing revisions and revokes private listeners on rotation', async () => {
    const uuid = randomUUID();
    const route = prefix + '/transfer/' + uuid;
    const grant = await createSender(server, route);
    const listing = await connect();
    const receipts = await connect();
    const privateTicket = () => senderTicket(uuid, 'receipt', grant.receiptToken);
    expect(await subscribe(listing, await senderTicket(uuid, 'transfer'))).toMatchObject({ rev: 0 });
    expect(await subscribe(receipts, await privateTicket())).toMatchObject({ rev: 0 });
    const publicChange = read(listing);
    const privateChange = read(receipts);
    const { body: file } = await uploadToReceiver(server, prefix, uuid, grant.writeToken).expect(200);
    expect(await publicChange).toMatchObject({ type: 'transfer.changed', rev: 1 });
    expect(await privateChange).toMatchObject({ type: 'receipt.changed', rev: 1 });

    const download = await request(server).get(prefix + '/download/' + uuid + '/' + file.uuid).expect(200);
    const confirm = () => request(server).post(route + '/claim/' + file.uuid + '/confirm')
      .set('X-Snap-Copy-Claim', download.headers['x-snap-copy-claim']).expect(200);
    const saved = read(receipts);
    await confirm();
    expect(await saved).toMatchObject({ type: 'receipt.changed', rev: 2 });
    await confirm();
    const stale = await privateTicket();
    const ended = read(receipts);
    const { body: rotated } = await request(server).post(route + '/recover')
      .send({ recoveryToken: grant.recoveryToken }).expect(200);
    expect(await ended).toMatchObject({ type: 'scope.ended', rev: 3 });
    expect(await subscribe(receipts, stale)).toMatchObject({ type: 'error', code: 'DENIED' });
    const current = await senderTicket(uuid, 'receipt', rotated.receiptToken);
    expect(await subscribe(receipts, current)).toMatchObject({ type: 'subscribed', rev: 3 });
    const reconnect = await connect();
    expect(await subscribe(reconnect, await senderTicket(uuid, 'transfer'))).toMatchObject({ rev: 1 });
    const snapshot = await request(server).get(route + '/status')
      .auth(rotated.receiptToken, { type: 'bearer' }).expect(200);
    expect(snapshot.body.receipts).toEqual([{ uuid: file.uuid, burned: false, savedAt: expect.any(String) }]);
    await request(server).head(route).expect('Transfer-Expires-At', download.headers['transfer-expires-at']);
  });

  it('ends only the revoked subscription when all three kinds share one socket', async () => {
    const uuid = randomUUID();
    const route = prefix + '/transfer/' + uuid;
    const grant = await createSender(server, route);
    const client = await connect();
    const intake = (await issue().expect(201)).body.ticket;
    const listing = await senderTicket(uuid, 'transfer');
    const receipts = await senderTicket(uuid, 'receipt', grant.receiptToken);
    for (const [sub, ticket] of [['inbox', intake], ['files', listing], ['private', receipts]]) {
      expect(await subscribe(client, ticket, sub)).toMatchObject({ type: 'subscribed', sub, rev: 0 });
    }

    const ended = read(client);
    const { body: rotated } = await request(server).post(route + '/recover')
      .send({ recoveryToken: grant.recoveryToken }).expect(200);
    expect(await ended).toMatchObject({ type: 'scope.ended', sub: 'private', rev: 1 });

    const files = read(client);
    await uploadToReceiver(server, prefix, uuid, rotated.writeToken).expect(200);
    expect(await files).toMatchObject({ type: 'transfer.changed', sub: 'files', rev: 1 });
    const inbox = read(client);
    await uploadToReceiver(server, prefix, id, writer).expect(200);
    expect(await inbox).toMatchObject({ type: 'receive.changed', sub: 'inbox', rev: 1 });

    const fresh = await senderTicket(uuid, 'receipt', rotated.receiptToken);
    expect(await subscribe(client, fresh, 'private')).toMatchObject({ type: 'subscribed', rev: 2 });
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
    await uploadToReceiver(server, prefix, id, writer).expect(200);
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
