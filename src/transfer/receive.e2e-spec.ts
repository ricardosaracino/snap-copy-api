import type { NestExpressApplication } from '@nestjs/platform-express';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, utimes } from 'node:fs/promises';
import { request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import request from 'supertest';
import { createTestApp } from '../../test/create-test-app.js';
import { manifestFixture } from '../../test/manifest.js';
import { ThumbnailService } from '../thumbnail/thumbnail.service.js';
import { TransferService } from './transfer.service.js';

const temp = await realpath(tmpdir());

describe.each(['standard', 'secure'] as const)('%s Reverse Copy', mode => {
  const prefix = mode === 'secure' ? '/secure' : '';
  const receive = '/receive';
  const other = prefix ? 'standard' : 'secure';
  let root: string;
  let app: NestExpressApplication;
  let server: Server;
  let url: string;
  let writer: string;
  let uuid: string;

  beforeEach(async () => {
    root = await mkdtemp(join(temp, 'snap-copy-receive-'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await app?.close();
    expect(dirname(root)).toBe(temp);
    expect(basename(root)).toMatch(/^snap-copy-receive-/);
    await rm(root, { recursive: true, force: true });
  });

  async function init(settings: Partial<Parameters<typeof createTestApp>[0]> = {}) {
    app = await createTestApp({
      UPLOAD_DIR: join(root, 'standard'),
      SECURE_UPLOAD_DIR: join(root, 'secure'),
      ...settings,
    });
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
  }

  function status(token = writer) {
    return request(server).get(url).query({ mode }).auth(token, { type: 'bearer' });
  }

  function stop(token = writer) {
    return request(server).delete(url).query({ mode }).auth(token, { type: 'bearer' });
  }

  async function create() {
    const { body } = await request(server).post(receive).send({ mode })
      .expect('Cache-Control', 'no-store').expect('X-Content-Type-Options', 'nosniff').expect(201);
    uuid = body.uuid;
    writer = body.writeToken;
    url = receive + '/' + uuid;
    expect(Object.keys(body).sort()).toEqual(['expiresAt', 'serverTime', 'uuid', 'writeToken']);
    expect(writer).toMatch(/^[a-zA-Z0-9_-]{43}$/);
    expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.parse(body.serverTime));
    return body;
  }

  function filename() {
    return prefix ? randomBytes(48).toString('base64url') : randomUUID() + '.txt';
  }

  function upload(token = writer) {
    return request(server).post(prefix + '/upload/' + uuid)
      .auth(token, { type: 'bearer' }).attach('file', randomBytes(80), filename());
  }

  it('rejects invalid receive requests without exposing their contents', async () => {
    await init();
    await request(server).post(receive).send({ mode: 'wrong' }).expect(400);
    await request(server).post(receive).send({ mode, extra: true }).expect(400);
    await request(server).post(receive).send('text').expect(415);
    await request(server).post(receive).send({ data: 'x'.repeat(1024) }).expect(413);
    const bad = await request(server).post(receive)
      .type('json').send('{"secret":"hidden').expect('Cache-Control', 'no-store').expect(400);
    expect(bad.text).not.toContain('hidden');
  });

  it('applies the same JSON limits to creation, tickets and manifest publication', async () => {
    await init();
    await create();
    const endpoints = [
      { send: () => request(server).post(receive), body: { mode } },
      { send: () => request(server).post('/event-tickets'), body: { kind: 'receive', mode, id: uuid } },
      ...(prefix ? [{ send: () => request(server).put('/secure/manifest/' + uuid), body: manifestFixture }] : []),
    ];
    for (const endpoint of endpoints) {
      const send = () => endpoint.send().auth(writer, { type: 'bearer' }).type('json');
      const json = JSON.stringify(endpoint.body).padEnd(1024);
      await send().send(json + ' ').expect('Cache-Control', 'no-store').expect(413);
      await send().set('Content-Encoding', 'gzip').send(json).expect(415);
      const invalid = await send().send('{"secret":"hidden').expect(400);
      expect(invalid.text).not.toContain('hidden');
      await send().send(json).expect(201);
    }
  });

  it('allocates immediately and reclaims abandoned empty transfers after expiry', async () => {
    await init({ MAX_ACTIVE_TRANSFERS: 1 });
    const created = await create();
    const manager = app.get(TransferService)[mode];
    expect(manager.storage.budget.used).toBeGreaterThan(0);
    expect(Date.parse(created.expiresAt) - Date.parse(created.serverTime)).toBeLessThanOrEqual(600000);
    await request(server).post(receive).send({ mode: other }).expect(503);
    await request(server).put(prefix + '/transfer/' + randomUUID()).expect(503);
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(created.expiresAt));
    await status().expect(404);
    await upload().expect(401);
    await manager.cleanup();
    expect(manager.storage.budget.used).toBe(0);
    expect(manager.storage.budget.reserved).toBe(0);
    await request(server).post(receive).send({ mode: other }).expect(201);
  });

  it('protects receive requests before parsing production traffic', async () => {
    await init();
    await create();
    vi.stubEnv('NODE_ENV', 'production');
    await request(server).post(receive).expect('Cache-Control', 'no-store').expect(403);
    await request(server).post('/event-tickets').expect(403);
    await status().expect(403);
    await stop().expect(403);
    await status().set('X-Forwarded-Proto', 'https').expect(200);
    await stop().set('X-Forwarded-Proto', 'https').expect(200);
  });

  it('binds write access to the QR transfer and its mode', async () => {
    await init();
    const previous = await create();
    const created = await create();
    const { body } = await status().expect(200);
    expect(body).toEqual({ readable: false, expiresAt: created.expiresAt, serverTime: expect.any(String) });
    await request(server).get(url).query({ mode: other }).auth(writer, { type: 'bearer' }).expect(404);
    await request(server).get(url).auth(writer, { type: 'bearer' }).expect(400);
    await request(server).get(url).query({ mode }).expect(401);
    await request(server).delete(url).query({ mode }).expect(401);
    await stop().send({ mode }).expect(400);
    await status(previous.writeToken).expect(401);
    await stop(previous.writeToken).expect(401);
    await upload(previous.writeToken).expect(401);
    const normal = randomUUID();
    const regular = await request(server).put(prefix + '/transfer/' + normal).expect(201);
    await request(server).delete(receive + '/' + normal).query({ mode })
      .auth(regular.body.writeToken, { type: 'bearer' }).expect(404);
    await upload().expect(200);
  });

  it('frees an unused transfer immediately on stop', async () => {
    await init({ MAX_ACTIVE_TRANSFERS: 1 });
    const previous = await create();
    await stop().expect(200, { readable: false });
    await status().expect(404);
    await upload().expect(404);
    expect(app.get(TransferService).limits.budget.used).toBe(0);
    const next = await create();
    expect(next.uuid).not.toBe(previous.uuid);
    expect(next.writeToken).not.toBe(previous.writeToken);
  });

  it('frees abandoned empty transfers before accepting requests after restart', async () => {
    const settings = { MAX_ACTIVE_TRANSFERS: 1 };
    await init(settings);
    await create();
    if (prefix) {
      await request(server).put('/secure/manifest/' + uuid)
        .auth(writer, { type: 'bearer' }).send(manifestFixture).expect(201);
    }
    await app.close();
    await init(settings);
    expect(app.get(TransferService).limits.budget).toMatchObject({ used: 0, reserved: 0 });
    await status().expect(404);
    await request(server).post(receive).send({ mode: other }).expect(201);
  });

  it('gates the gallery on saved files and a secure manifest, then closes writes alone', async () => {
    await init();
    await create();
    await upload().expect(200);
    const first = (await status().expect(200)).body;
    expect(first.readable).toBe(!prefix);
    if (prefix) {
      await request(server).put('/secure/manifest/' + uuid).send(manifestFixture)
        .auth('x'.repeat(43), { type: 'bearer' }).expect(401);
      await request(server).put('/secure/manifest/' + uuid).send(manifestFixture)
        .auth(writer, { type: 'bearer' }).expect(201);
    }
    await upload().expect(200);
    const next = (await status().expect(200)).body;
    expect(next.readable).toBe(true);
    await stop().expect(200, { readable: true });
    await upload().expect(401);
    await request(server).delete(prefix + '/transfer/' + uuid).auth(writer, { type: 'bearer' }).expect(401);
    if (prefix) {
      await request(server).put('/secure/manifest/' + uuid).send(manifestFixture)
        .auth(writer, { type: 'bearer' }).expect(401);
      await request(server).get('/secure/manifest/' + uuid).expect(200, manifestFixture);
    }
    const listing = await request(server).get(prefix + '/download/' + uuid).expect(200);
    expect(listing.body.files).toHaveLength(2);
    await status().expect(404);
  });

  it('rejects publication if revocation races a streaming upload', async () => {
    await init();
    await create();
    const render = vi.spyOn(app.get(ThumbnailService), 'render');
    const store = app.get(TransferService)[mode].storage;
    const initial = store.budget.used;
    const client = httpRequest((await app.getUrl()) + prefix + '/upload/' + uuid, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + writer,
        'Connection': 'close',
        'Content-Type': 'multipart/form-data; boundary=boundary',
      },
    });
    try {
      const reply = once(client, 'response');
      client.write('--boundary\r\nContent-Disposition: form-data; name="file"; filename="' +
        filename() + '"\r\nContent-Type: application/octet-stream\r\n\r\n');
      client.write(Buffer.alloc(256 * 1024));
      await vi.waitFor(() => expect(store.budget.used).toBeGreaterThan(initial));
      await stop().expect(200, { readable: false });
      client.end('\r\n--boundary--\r\n');
      const [response] = await reply;
      response.resume();
      expect(response.statusCode).toBe(401);
      expect(render).not.toHaveBeenCalled();
      expect(store.budget.used).toBe(initial);
      await request(server).get(prefix + '/download/' + uuid).expect(200, { files: [] });
      await upload().expect(401);
    } finally {
      client.destroy();
    }
  });

  it('updates gallery readiness after cleanup removes an original', async () => {
    await init();
    await create();
    const { body } = await upload().expect(200);
    if (prefix) {
      await request(server).put('/secure/manifest/' + uuid).send(manifestFixture)
        .auth(writer, { type: 'bearer' }).expect(201);
    }
    const before = (await status().expect(200)).body;
    expect(before.readable).toBe(true);
    const manager = app.get(TransferService)[mode];
    const directory = manager.storage.transfers.get(uuid)!.directory;
    const expired = new Date(Date.now() - manager.storage.retention - 1000);
    await utimes(join(directory, body.slug), expired, expired);
    await manager.cleanup();
    const after = (await status().expect(200)).body;
    expect(after.readable).toBe(false);
    await upload().expect(200);
  });

  it('persists the link and restores files read-only after restart', async () => {
    await init();
    await create();
    await upload().expect(200);
    const path = app.get(TransferService)[mode].storage.transfers.get(uuid)!.record;
    const data = await readFile(path, 'utf8');
    expect(JSON.parse(data).receiveId).toBe(uuid);
    expect(data).not.toContain(writer);
    await app.close();
    await init();
    await status().expect(404);
    await upload().expect(401);
    expect((await request(server).get(prefix + '/download/' + uuid).expect(200)).body.files).toHaveLength(1);
  });

  it('stops new writes at the fixed grant deadline even when the transfer was renewed', async () => {
    await init({ UPLOAD_RETENTION_MINUTES: 5 });
    await create();
    const { body } = await status().expect(200);
    const deadline = Date.parse(body.expiresAt);
    expect(deadline - Date.parse(body.serverTime)).toBeLessThanOrEqual(300000);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(deadline - 10000);
    await upload().expect(200);
    clock.mockReturnValue(deadline);
    await status().expect(404);
    await upload().expect(401);
    await request(server).head(prefix + '/transfer/' + uuid).expect(204);
  });
});
