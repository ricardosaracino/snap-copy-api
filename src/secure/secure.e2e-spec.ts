import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import request from 'supertest';
import { createTestApp } from '../../test/create-test-app.js';
import { manifestFixture } from '../../test/manifest.js';
import { CleanupService } from '../cleanup.service.js';
import { paths } from '../transfer/transfer-paths.js';
import { manifestLimit } from './secure-manifest.js';

const temp = await realpath(tmpdir());
const binary = 'application/octet-stream';
const hour = 3_600_000;

describe('Secure Transfer HTTP contract', () => {
  let app: NestExpressApplication;
  let root: string;
  let secure: string;
  let standard: string;
  let server: Server;
  let uuid: string;
  let encFilename: string;
  let thumbnail: string;
  let listing: string;
  let transfer: string;
  let upload: string;
  let download: string;
  let manifest: string;

  async function start() {
    app = await createTestApp({ UPLOAD_DIR: standard, SECURE_UPLOAD_DIR: secure });
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
  }

  beforeEach(async () => {
    root = await mkdtemp(join(temp, 'snap-copy-secure-http-'));
    standard = join(root, 'standard');
    secure = join(root, 'secure');
    uuid = randomUUID();
    encFilename = randomBytes(56).toString('base64url');
    listing = '/secure/download/' + uuid;
    transfer = '/secure/transfer/' + uuid;
    upload = '/secure/upload/' + uuid;
    download = listing + '/' + encFilename;
    thumbnail = '/secure/thumbnail/' + uuid + '/' + encFilename;
    manifest = '/secure/manifest/' + uuid;
    await start();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    expect(dirname(root)).toBe(temp);
    expect(basename(root)).toMatch(/^snap-copy-secure-http-/);
    await rm(root, { recursive: true, force: true });
  });

  async function create(id = uuid) {
    const response = await request(server).put('/secure/transfer/' + id)
      .expect(201).expect('Cache-Control', 'no-store');
    expect(response.body).toEqual({
      expiresAt: expect.any(String),
      writeToken: expect.stringMatching(/^[\w-]{43}$/),
    });
    return 'Bearer ' + response.body.writeToken;
  }

  function publish(auth: string, details: object = manifestFixture) {
    return request(server).put(manifest).set('Authorization', auth).send(details);
  }

  function post(auth: string, bytes = randomBytes(41), token = encFilename) {
    return request(server).post(upload).set('Authorization', auth).attach('file', bytes, token);
  }

  it('accepts encrypted files before the manifest and restores them after a restart', async () => {
    const startTime = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startTime);
    const auth = await create();
    const layout = paths(secure, uuid);
    const access = JSON.parse(await readFile(layout.record, 'utf8'));
    expect(await readdir(layout.directory)).toEqual(['access.json']);
    await post('Bearer invalid').expect(401);
    await publish(auth, {}).expect(400);
    const original = randomBytes(50);
    const preview = randomBytes(41);
    clock.mockReturnValue(startTime + 10_000);
    await post(auth, original).attach('thumbnail', preview, encFilename).expect(200);
    expect(JSON.parse(await readFile(layout.record, 'utf8'))).toEqual({
      digest: access.digest, expiresAt: startTime + 10_000 + hour,
    });
    expect((await readdir(layout.directory)).sort()).toEqual(['access.json', encFilename].sort());
    await request(server).get(manifest).expect(404);

    await app.close();
    await start();
    await request(server).get(manifest).expect(404);
    expect(original.equals((await request(server).get(download).expect(200)).body)).toBe(true);
    expect(preview.equals((await request(server).get(thumbnail).expect(200)).body)).toBe(true);
    const before = await request(server).get(listing).expect(200);
    expect(before.body.files).toHaveLength(1);
    clock.mockReturnValue(startTime + 20_000);
    const renewed = startTime + 20_000 + hour;
    const expiresAt = new Date(renewed).toISOString();
    await publish(auth).expect(201).expect('Transfer-Expires-At', expiresAt);
    await publish(auth).expect(204).expect('Transfer-Expires-At', expiresAt);
    const details = await request(server).get(manifest)
      .expect('Transfer-Expires-At', expiresAt).expect(200, manifestFixture);
    expect(details.headers['x-expires-at']).toBeUndefined();
    await request(server).get(listing).expect(200, before.body);
    expect(JSON.parse(await readFile(layout.record, 'utf8'))).toEqual({
      digest: access.digest, expiresAt: renewed,
    });
  });

  it('renews on accepted manifest writes and leaves failed reads and writes unchanged', async () => {
    const startTime = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startTime);
    const auth = await create();
    const { record } = paths(secure, uuid);
    const read = async () => JSON.parse(await readFile(record, 'utf8')).expiresAt;
    clock.mockReturnValue(startTime + 10_000);
    await request(server).get(manifest).set('Authorization', auth).expect(404);
    await publish(auth, {}).expect(400);
    expect(await read()).toBe(startTime + hour);
    await publish(auth).expect(201);
    expect(await read()).toBe(startTime + 10_000 + hour);
    clock.mockReturnValue(startTime + 20_000);
    await publish(auth, { ...manifestFixture, salt: 'AAAAAAAAAAAAAAAAAAAAAA' }).expect(409);
    expect(await read()).toBe(startTime + 10_000 + hour);
    const renewed = startTime + 20_000 + hour;
    await publish(auth).expect(204).expect('Transfer-Expires-At', new Date(renewed).toISOString());
    expect(await read()).toBe(renewed);
  });

  it('accepts the manifest and first file concurrently', async () => {
    const auth = await create();
    await Promise.all([post(auth).expect(200), publish(auth).expect(201)]);
    await request(server).get(manifest).expect(200, manifestFixture);
    await request(server).get(download).expect(200);
    expect(await readdir(paths(secure, uuid).staging)).toEqual([]);
  });

  it('lists encrypted names directly and removes the matching preview with one DELETE', async () => {
    const auth = await create();
    const original = randomBytes(41);
    const preview = randomBytes(101);
    const layout = paths(secure, uuid);
    const folder = Buffer.from(uuid).toString('base64url');
    expect(layout.directory).toBe(join(secure, folder));
    await request(server).get(manifest).expect(404);
    await publish(auth).expect(201);
    const { kdf, ...fields } = manifestFixture;
    await publish(auth, { ...fields, kdf }).expect(204);
    await publish(auth, { ...manifestFixture, nonce: randomBytes(24).toString('base64url') }).expect(409);
    const details = await request(server).get(manifest).expect(200)
      .expect('Cache-Control', 'no-store').expect('X-Content-Type-Options', 'nosniff');
    expect(details.type).toBe('application/json');
    expect(details.body).toEqual(manifestFixture);
    expect(Number.isFinite(Date.parse(details.headers['transfer-expires-at']))).toBe(true);
    await request(server).get(listing).expect(200, { files: [] });
    await post(auth, original).attach('thumbnail', preview, encFilename)
      .expect(200, { encFilename, filename: encFilename });
    expect((await readdir(secure)).sort()).toEqual(['.incoming', '.thumbs', folder].sort());
    expect((await readdir(layout.directory)).sort()).toEqual(['access.json', 'manifest.json', encFilename].sort());
    expect(original.equals(await readFile(join(layout.directory, encFilename)))).toBe(true);
    expect(preview.equals(await readFile(join(layout.thumbs, encFilename, 'thumbnail.webp')))).toBe(true);
    expect(await readdir(layout.staging)).toEqual([]);
    const record = await readFile(layout.record, 'utf8');
    expect(record).not.toContain(auth.slice(7));
    expect(Object.keys(JSON.parse(record)).sort()).toEqual(['digest', 'expiresAt']);
    const { mtimeMs } = await stat(join(layout.directory, encFilename));
    const expiresAt = new Date(Math.ceil(mtimeMs) + hour).toISOString();
    await request(server).get(listing).expect('Cache-Control', 'no-store').expect(200, {
      files: [{
        encFilename, filename: encFilename, size: 41, expiresAt,
        thumbnailUrl: thumbnail, thumbnailLargeUrl: null,
      }],
    });
    for (const [url, bytes] of [[download, original], [thumbnail, preview]] as const) {
      const response = await request(server).get(url).expect(200).expect('Content-Type', binary);
      expect(bytes.equals(response.body)).toBe(true);
      expect(response.headers['content-disposition']).toBeUndefined();
    }
    await app.close();
    await start();
    expect(original.equals((await request(server).get(download).expect(200)).body)).toBe(true);
    await request(server).delete(upload + '/' + encFilename).set('Authorization', auth).expect(204);
    await request(server).get(download).expect(404);
    await request(server).get(thumbnail).expect(404);
    await request(server).get(listing).expect(200, { files: [] });
    expect(JSON.parse(await readFile(layout.manifest, 'utf8'))).toEqual(manifestFixture);
    expect(await readdir(layout.thumbs)).toEqual([]);
    await request(server).delete('/secure/' + uuid).set('Authorization', auth).expect(404);
    await request(server).get(manifest).expect(200, manifestFixture);
    await request(server).delete(transfer).set('Authorization', auth).expect(204);
    await request(server).get(manifest).expect(404);
  });

  it('replaces a file by encoded name, clears an obsolete preview and preserves the manifest', async () => {
    const auth = await create();
    await publish(auth).expect(201);
    await post(auth).attach('thumbnail', randomBytes(45), encFilename).expect(200);
    const replacement = randomBytes(123);
    await post(auth, replacement).expect(200);
    await post(auth, replacement).expect(200);
    expect(replacement.equals((await request(server).get(download).expect(200)).body)).toBe(true);
    await request(server).get(thumbnail).expect(404);
    const response = await request(server).get(listing).expect(200);
    expect(response.body.files).toHaveLength(1);
    expect(response.body.files[0]).toMatchObject({ encFilename, size: 123, thumbnailUrl: null });
    expect((await request(server).get(manifest).expect(200)).body).toEqual(manifestFixture);
  });

  it('isolates modes and checks the sender for every mutation', async () => {
    const auth = await create();
    const other = await create(randomUUID());
    const standardSender = await request(server).put('/transfer/' + uuid).expect(201);
    const standardAuth = 'Bearer ' + standardSender.body.writeToken;
    await publish(auth).expect(201);
    for (const wrong of [other, standardAuth, 'Bearer broken']) {
      await publish(wrong).expect(401);
      await post(wrong).expect(401);
      await request(server).delete(upload + '/' + encFilename).set('Authorization', wrong).expect(401);
      await request(server).delete(transfer).set('Authorization', wrong).expect(401);
    }
    await request(server).post(upload).attach('file', randomBytes(41), encFilename).expect(401);
    await request(server).delete(upload + '/' + encFilename).expect(401);
    await request(server).delete(transfer).expect(401)
      .expect('Cache-Control', 'no-store').expect('X-Content-Type-Options', 'nosniff');
    await request(server).post('/upload/' + uuid).set('Authorization', auth)
      .attach('file', Buffer.from('plain'), 'sample').expect(401);
    await post(auth).expect(200);
    await request(server).get('/download/' + uuid).expect(200, { files: [] });
    await request(server).post('/upload/' + uuid).set('Authorization', standardAuth)
      .attach('file', Buffer.from('plain'), 'sample').expect(200);
    const results = await request(server).get(listing).expect(200);
    expect(results.body.files).toHaveLength(1);
    expect(results.body.files[0].encFilename).toBe(encFilename);
  });

  it('rejects invalid groups, unsafe names, plaintext fields and malformed uploads', async () => {
    const logger = vi.spyOn(Logger.prototype, 'error');
    await request(server).post('/secure').expect(404);
    await request(server).post('/secure/upload').expect(404);
    await request(server).put('/secure/transfer').expect(404);
    for (const id of ['invalid', '../outside']) {
      await request(server).put('/secure/transfer/' + encodeURIComponent(id)).expect(400);
    }
    await request(server).get('/secure/download/bad').expect(400);
    await request(server).put(transfer).send({ uuid }).expect(400);
    await request(server).put(transfer).type('json').send('{"secret":broken}').expect(400);
    await request(server).put(transfer).type(binary).send(randomBytes(16)).expect(400);
    for (const field of ['userSecret', 'wrappingKey', 'transferKey', 'streamKey', 'password', 'filename']) {
      const response = await request(server).put(transfer).send({ [field]: 'private value' }).expect(400);
      expect(response.text).not.toContain('private value');
    }
    const auth = await create();
    await publish(auth).expect(201);
    await request(server).post(upload).type('json').send({ filename: 'private value' }).expect(415);
    for (const name of ['access.json', 'manifest.json', randomUUID(), 'x'.repeat(256), encFilename + '=']) {
      await post(auth, randomBytes(41), name).expect(400);
      await request(server).get(listing + '/' + name).expect(400);
      await request(server).delete(upload + '/' + name).set('Authorization', auth).expect(400);
    }
    await post(auth, randomBytes(40)).expect(400);
    await post(auth).field('name', 'private value').expect(400);
    await post(auth).attach('thumbnail', randomBytes(42), randomBytes(48).toString('base64url')).expect(400);
    expect(await readdir(paths(secure, uuid).staging)).toEqual([]);
    expect(JSON.stringify(logger.mock.calls)).not.toContain('private value');
    expect(JSON.stringify(logger.mock.calls)).not.toContain(auth.slice(7));
  });

  it('only accepts a bounded JSON manifest with the supported encryption parameters', async () => {
    const auth = await create();
    const logger = vi.spyOn(Logger.prototype, 'error');
    const { kdf, salt, nonce, wrappedTransferKey } = manifestFixture;
    for (const invalid of [
      {},
      { ...manifestFixture, version: 1 },
      { ...manifestFixture, kdf: { ...kdf, algorithm: 'other' } },
      { ...manifestFixture, kdf: { ...kdf, iterations: 1 } },
      { ...manifestFixture, kdf: { ...kdf, memoryMiB: 1024 } },
      { ...manifestFixture, kdf: { ...kdf, extra: true } },
      { ...manifestFixture, salt: salt.slice(0, -1) + 'B' },
      { ...manifestFixture, nonce: nonce.slice(1) },
      { ...manifestFixture, wrappedTransferKey: wrappedTransferKey + '=' },
      { ...manifestFixture, transferKey: 'private value' },
      { ...manifestFixture, files: [] },
    ]) {
      const response = await publish(auth, invalid).expect(400);
      expect(response.text).not.toContain('private value');
    }
    await request(server).put(manifest).set('Authorization', auth).type(binary).send(randomBytes(94)).expect(415);
    await request(server).put(manifest).set('Authorization', auth).type('json').send('{"private value":').expect(400);
    await publish(auth, { salt: 'A'.repeat(manifestLimit) }).expect(413);
    expect(JSON.stringify(logger.mock.calls)).not.toContain('private value');
    await request(server).get(manifest).expect(404);
    await publish(auth).expect(201);
  });

  it.each([1, 40, 1_048_618])('stores and returns all %i preview bytes unchanged', async size => {
    const auth = await create();
    const bytes = randomBytes(size);
    await post(auth).attach('thumbnail', bytes, encFilename).expect(200);
    const result = await request(server).get(listing).expect(200);
    expect(result.body.files[0].thumbnailUrl).toBe(thumbnail);
    const response = await request(server).get(thumbnail).expect(200)
      .expect('Content-Type', binary).expect('Content-Length', String(size));
    expect(bytes.equals(response.body)).toBe(true);
    await request(server).delete(upload + '/' + encFilename).set('Authorization', auth).expect(204);
    expect(await readdir(paths(secure, uuid).staging)).toEqual([]);
    await request(server).get(listing).expect(200, { files: [] });
  });

  it('enforces expiry before the sweep including after restart', async () => {
    const auth = await create();
    await publish(auth).expect(201);
    await post(auth).expect(200);
    const initial = await request(server).get(manifest).expect(200);
    const deadline = Date.parse(initial.headers['transfer-expires-at']);
    await app.close();
    await start();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(deadline);
    for (const url of [listing, download, manifest]) {
      await request(server).get(url).expect(404);
    }
    await post(auth).expect(404);
    const { directory, record } = paths(secure, uuid);
    expect(JSON.parse(await readFile(record, 'utf8')).expiresAt).toBe(deadline);
    const { mtimeMs } = await stat(directory);
    clock.mockReturnValue(Math.max(deadline, Math.ceil(mtimeMs) + hour));
    await app.get(CleanupService).cleanup();
    await expect(readdir(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('removes partial multipart data on disconnect', async () => {
    const auth = await create();
    await publish(auth).expect(201);
    const layout = paths(secure, uuid);
    const { port } = server.address() as AddressInfo;
    const client = httpRequest({
      host: '127.0.0.1', port, path: upload, method: 'POST', agent: false,
      headers: { Authorization: auth, 'Content-Type': 'multipart/form-data; boundary=boundary' },
    });
    client.on('error', () => undefined);
    try {
      client.write('--boundary\r\nContent-Disposition: form-data; name="file"; filename="' +
        encFilename + '"\r\nContent-Type: application/octet-stream\r\n\r\n');
      client.write(randomBytes(4096));
      await vi.waitFor(async () => expect(await readdir(layout.staging)).toHaveLength(1));
      await request(server).get(download).expect(404);
    } finally {
      client.destroy();
    }
    await vi.waitFor(async () => expect(await readdir(layout.staging)).toEqual([]));
    await request(server).get(listing).expect(200, { files: [] });
  });
});
