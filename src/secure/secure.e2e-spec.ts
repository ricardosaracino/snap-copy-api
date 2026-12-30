import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { join } from 'node:path';
import request from 'supertest';
import { closeTestApp, createTransferTestApp } from '../../test/create-test-app.js';
import { storedAccess, withDatabase } from '../../test/database.js';
import { missingFileUuid, uuidV4 } from '../../test/groups.js';
import { manifestFixture } from '../../test/manifest.js';
import { filePart, openUpload } from '../../test/multipart.js';
import { createTestDirectory } from '../../test/temp-directory.js';
import { CleanupService } from '../cleanup.service.js';
import { TRANSFER_JSON_BYTES } from '../transfer/transfer-limits.js';
import { paths } from '../transfer/transfer-paths.js';

const binary = 'application/octet-stream';
const hour = 3_600_000;

describe('Secure Transfer HTTP contract', () => {
  let app: NestExpressApplication;
  let root: string;
  let secure: string;
  let server: Server;
  let uuid: string;
  let filename: string;
  let listing: string;
  let transfer: string;
  let upload: string;
  let manifest: string;

  async function start() {
    app = await createTransferTestApp(root);
    server = app.getHttpServer();
  }

  beforeEach(async () => {
    root = await createTestDirectory('secure-http');
    secure = join(root, 'secure');
    uuid = randomUUID();
    filename = randomBytes(56).toString('base64url');
    listing = '/secure/download/' + uuid;
    transfer = '/secure/transfer/' + uuid;
    upload = '/secure/upload/' + uuid;
    manifest = '/secure/manifest/' + uuid;
    await start();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeTestApp(app, root);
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

  function post(auth: string, bytes = randomBytes(41), multipartName = filename) {
    return request(server).post(upload).set('Authorization', auth).attach('file', bytes, multipartName);
  }

  function fileUrls(fileUuid: string) {
    expect(fileUuid).toMatch(uuidV4);
    return {
      download: listing + '/' + fileUuid,
      thumbnail: '/secure/thumbnail/' + uuid + '/' + fileUuid,
    };
  }

  it('accepts encrypted files before the manifest and restores them after a restart', async () => {
    const startTime = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startTime);
    const auth = await create();
    const layout = paths(secure, uuid);
    const access = await storedAccess(app, uuid, 'secure');
    expect(await readdir(layout.directory)).toEqual([]);
    await post('Bearer invalid').expect(401);
    await publish(auth, {}).expect(400);
    const original = randomBytes(50);
    const preview = randomBytes(41);
    clock.mockReturnValue(startTime + 10_000);
    const saved = await post(auth, original).attach('thumbnail', preview, filename).expect(200);
    const { download, thumbnail } = fileUrls(saved.body.uuid);
    expect(await storedAccess(app, uuid, 'secure')).toEqual({
      ...access, expiresAt: startTime + 10_000 + hour,
    });
    expect(await readdir(layout.directory)).toEqual([saved.body.uuid]);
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
    expect(await storedAccess(app, uuid, 'secure')).toEqual({
      ...access, manifestJson: JSON.stringify(manifestFixture), expiresAt: renewed,
    });
  });

  it('renews on accepted manifest writes and leaves failed reads and writes unchanged', async () => {
    const startTime = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startTime);
    const auth = await create();
    const read = async () => (await storedAccess(app, uuid, 'secure')).expiresAt;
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

  it('rolls back the deadline and retains the reservation on a manifest database failure', async () => {
    const auth = await create();
    const original = await storedAccess(app, uuid, 'secure');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    withDatabase(db => db.exec(`
      CREATE TRIGGER reject_manifest BEFORE UPDATE OF manifest_json ON transfers
      BEGIN SELECT RAISE(ABORT, 'private manifest failure'); END
    `));
    try {
      const failure = await publish(auth).expect(503);
      expect(failure.text).not.toContain('private manifest failure');
      await request(server).get(manifest).expect(404);
      expect(await storedAccess(app, uuid, 'secure')).toEqual(original);
    } finally {
      withDatabase(db => db.exec('DROP TRIGGER reject_manifest'));
    }
    await publish(auth).expect(201);
    await publish(auth).expect(204);
    expect(await readdir(paths(secure, uuid).directory)).toEqual([]);
    await request(server).delete(transfer).set('Authorization', auth).expect(204);
    await expect(storedAccess(app, uuid, 'secure')).rejects.toMatchObject({ status: 404 });
  });

  it('accepts the manifest and first file concurrently', async () => {
    const auth = await create();
    const [saved] = await Promise.all([post(auth).expect(200), publish(auth).expect(201)]);
    const { download } = fileUrls(saved.body.uuid);
    await request(server).get(manifest).expect(200, manifestFixture);
    await request(server).get(download).expect(200);
    expect(await readdir(paths(secure, uuid).staging)).toEqual([]);
  });

  it('lists encrypted names directly and removes the matching preview with one DELETE', async () => {
    const auth = await create();
    const original = randomBytes(41);
    const preview = randomBytes(101);
    const layout = paths(secure, uuid);
    const folder = uuid;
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
    const saved = await post(auth, original).attach('thumbnail', preview, filename).expect(200);
    expect((await readdir(secure)).sort()).toEqual(['.incoming', '.thumbs', folder].sort());
    const id = saved.body.uuid;
    const { download, thumbnail } = fileUrls(id);
    expect((await readdir(layout.directory)).sort()).toEqual([id]);
    expect(original.equals(await readFile(join(layout.directory, id)))).toBe(true);
    expect(preview.equals(await readFile(join(layout.thumbs, id, 'thumbnail.webp')))).toBe(true);
    expect(await readdir(layout.staging)).toEqual([]);
    const record = await storedAccess(app, uuid, 'secure');
    expect(JSON.stringify(record)).not.toContain(auth.slice(7));
    expect(record.digest).toMatch(/^[a-f0-9]{64}$/);
    const expiresAt = saved.body.expiresAt;
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
    expect(saved.body).toEqual({
      uuid: id, filename, size: 41, expiresAt,
      thumbnailUrl: thumbnail, thumbnailLargeUrl: null,
    });
    await request(server).get(listing).expect('Cache-Control', 'no-store').expect(200, {
      files: [saved.body],
    });
    for (const [url, bytes] of [[download, original], [thumbnail, preview]] as const) {
      const response = await request(server).get(url).expect(200).expect('Content-Type', binary);
      expect(bytes.equals(response.body)).toBe(true);
      expect(response.headers['content-disposition']).toBeUndefined();
    }
    await app.close();
    await start();
    expect(original.equals((await request(server).get(download).expect(200)).body)).toBe(true);
    await request(server).delete(upload + '/' + id).set('Authorization', auth).expect(204);
    await request(server).get(download).expect(404);
    await request(server).get(thumbnail).expect(404);
    await request(server).get(listing).expect(200, { files: [] });
    expect((await storedAccess(app, uuid, 'secure')).manifestJson).toBe(JSON.stringify(manifestFixture));
    expect(await readdir(layout.thumbs)).toEqual([]);
    await request(server).delete('/secure/' + uuid).set('Authorization', auth).expect(404);
    await request(server).get(manifest).expect(200, manifestFixture);
    await request(server).delete(transfer).set('Authorization', auth).expect(204);
    await request(server).get(manifest).expect(404);
  });

  it('replaces by encrypted name, clears obsolete previews and preserves the manifest', async () => {
    const auth = await create();
    await publish(auth).expect(201);
    const first = await post(auth).attach('thumbnail', randomBytes(45), filename).expect(200);
    const replacement = randomBytes(123);
    const retry = await post(auth, replacement).expect(200);
    const saved = await post(auth, replacement).expect(200);
    const { download, thumbnail } = fileUrls(saved.body.uuid);
    expect(saved.body.uuid).not.toBe(retry.body.uuid);
    for (const stale of [first.body.uuid, retry.body.uuid]) {
      const previous = fileUrls(stale);
      await request(server).get(previous.download).expect(404);
      await request(server).get(previous.thumbnail).expect(404);
      await request(server).delete(upload + '/' + stale).set('Authorization', auth).expect(404);
    }
    expect(replacement.equals((await request(server).get(download).expect(200)).body)).toBe(true);
    await request(server).get(thumbnail).expect(404);
    const response = await request(server).get(listing).expect(200);
    expect(response.body.files).toEqual([saved.body]);
    expect(response.body.files[0]).toMatchObject({ filename, size: 123, thumbnailUrl: null });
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
      await request(server).delete(upload + '/' + missingFileUuid).set('Authorization', wrong).expect(401);
      await request(server).delete(transfer).set('Authorization', wrong).expect(401);
    }
    await request(server).post(upload).attach('file', randomBytes(41), filename).expect(401);
    await request(server).delete(upload + '/' + missingFileUuid).expect(401);
    await request(server).delete(transfer).expect(401)
      .expect('Cache-Control', 'no-store').expect('X-Content-Type-Options', 'nosniff');
    await request(server).post('/upload/' + uuid).set('Authorization', auth)
      .attach('file', Buffer.from('plain'), 'sample').expect(401);
    const saved = await post(auth).expect(200);
    await request(server).get('/download/' + uuid).expect(200, { files: [] });
    await request(server).post('/upload/' + uuid).set('Authorization', standardAuth)
      .attach('file', Buffer.from('plain'), 'sample').expect(200);
    const results = await request(server).get(listing).expect(200);
    expect(results.body.files).toHaveLength(1);
    expect(results.body.files).toEqual([saved.body]);
    await request(server).get('/download/' + uuid + '/' + saved.body.uuid).expect(404);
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
    await post(auth, randomBytes(41), randomUUID()).expect(400);
    await request(server).get(listing + '/' + filename).expect(400);
    for (const name of ['access.json', 'manifest.json', 'x'.repeat(256), filename + '=']) {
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
    await publish(auth, { salt: 'A'.repeat(TRANSFER_JSON_BYTES) }).expect(413);
    expect(JSON.stringify(logger.mock.calls)).not.toContain('private value');
    await request(server).get(manifest).expect(404);
    await publish(auth).expect(201);
  });

  it.each([1, 40, 1_048_618])('stores and returns all %i preview bytes unchanged', async size => {
    const auth = await create();
    const bytes = randomBytes(size);
    const saved = await post(auth).attach('thumbnail', bytes, filename).expect(200);
    const { thumbnail } = fileUrls(saved.body.uuid);
    const result = await request(server).get(listing).expect(200);
    expect(result.body.files[0].thumbnailUrl).toBe(thumbnail);
    const response = await request(server).get(thumbnail).expect(200)
      .expect('Content-Type', binary).expect('Content-Length', String(size));
    expect(bytes.equals(response.body)).toBe(true);
    await request(server).delete(upload + '/' + saved.body.uuid).set('Authorization', auth).expect(204);
    expect(await readdir(paths(secure, uuid).staging)).toEqual([]);
    await request(server).get(listing).expect(200, { files: [] });
  });

  it('enforces expiry before the sweep including after restart', async () => {
    const auth = await create();
    await publish(auth).expect(201);
    const saved = await post(auth).expect(200);
    const { download } = fileUrls(saved.body.uuid);
    const initial = await request(server).get(manifest).expect(200);
    const deadline = Date.parse(initial.headers['transfer-expires-at']);
    await app.close();
    await start();
    vi.spyOn(Date, 'now').mockReturnValue(deadline);
    for (const url of [listing, download, manifest]) {
      await request(server).get(url).expect(404);
    }
    await post(auth).expect(404);
    const { directory } = paths(secure, uuid);
    expect((await storedAccess(app, uuid, 'secure')).expiresAt).toBe(deadline);
    await app.get(CleanupService).cleanup();
    await expect(readdir(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('removes partial multipart data on disconnect', async () => {
    const auth = await create();
    await publish(auth).expect(201);
    const layout = paths(secure, uuid);
    const client = openUpload((await app.getUrl()) + upload, auth);
    client.on('error', () => undefined);
    try {
      client.write(filePart(filename));
      client.write(randomBytes(4096));
      await vi.waitFor(async () => expect(await readdir(layout.staging)).toHaveLength(1));
      await request(server).get(fileUrls(missingFileUuid).download).expect(404);
    } finally {
      client.destroy();
    }
    await vi.waitFor(async () => expect(await readdir(layout.staging)).toEqual([]));
    await request(server).get(listing).expect(200, { files: [] });
  });
});
