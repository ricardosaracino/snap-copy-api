import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import request from 'supertest';
import { closeTestApp, createTransferTestApp, type TestSettings } from '../../test/create-test-app.js';
import { storedAccess, withDatabase } from '../../test/database.js';
import { createSender, invalidFileUuids, missingFileUuid, uuidV4 } from '../../test/groups.js';
import { manifestBytes, manifestFixture } from '../../test/manifest.js';
import { endMultipart, filePart, openUpload } from '../../test/multipart.js';
import { png } from '../../test/preview.js';
import { createTestDirectory } from '../../test/temp-directory.js';
import { CleanupService } from '../cleanup.service.js';
import * as fileSystem from '../common/file-system.js';
import { minimumEncryptedBytes } from '../secure/secure-files.js';
import { FileMetadataStore } from './file-metadata.store.js';
import { paths } from './transfer-paths.js';
import { TransferService } from './transfer.service.js';

const secure = '/secure';
const hour = 3_600_000;
const encrypted = () => randomBytes(48).toString('base64url');

async function diskBytes(root: string) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const sizes = await Promise.all(entries.filter(entry => entry.isFile()).map(async entry =>
    (await stat(join(entry.parentPath, entry.name))).size,
  ));
  return sizes.reduce((sum, size) => sum + size, 0);
}

describe('Shared transfer rules', () => {
  let root: string;
  let uuid: string;
  let app: NestExpressApplication;
  let startup: Promise<NestExpressApplication> | undefined;
  let server: Server;
  let transfers: TransferService;

  beforeEach(async () => {
    root = await createTestDirectory('transfers');
    uuid = randomUUID();
    startup = undefined;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    // A timeout can interrupt startup while the SQLite worker still owns the database.
    await closeTestApp(startup, root);
  });

  it('requires UUID v4 for transfer creation in both modes', async () => {
    await start();
    for (const prefix of ['', '/secure']) {
      await request(server).put(prefix + '/transfer/00000000-0000-1000-8000-000000000001').expect(400);
    }
  });

  const layout = (mode: string) => paths(join(root, mode ? 'secure' : 'standard'), uuid);

  const access = (mode: string) => storedAccess(app, uuid, mode ? 'secure' : 'standard');

  async function start(settings: Partial<TestSettings> = {}) {
    startup = createTransferTestApp(root, settings);
    app = await startup;
    server = app.getHttpServer();
    transfers = app.get(TransferService);
  }

  async function create(mode: string, id = uuid) {
    const { writeToken } = await createSender(server, mode + '/transfer/' + id);
    return 'Bearer ' + writeToken;
  }

  function upload(mode: string, auth: string, data: Buffer, name: string) {
    return request(server).post(mode + '/upload/' + uuid).set('Authorization', auth)
      .attach('file', data, name);
  }

  async function uploadWithPreview(mode: string, auth: string, filename = mode ? encrypted() : 'photo.png') {
    const response = mode
      ? await upload(mode, auth, randomBytes(41), filename).attach('thumbnail', randomBytes(41), filename).expect(200)
      : await upload(mode, auth, await png(), filename).expect(200);
    expect(response.body).toMatchObject({ uuid: expect.stringMatching(uuidV4), filename });
    return response.body.uuid as string;
  }

  async function expectUnavailable(
    prefix: string, transfer: string, id: string, status: 400 | 404, token?: string,
  ) {
    const key = '/' + transfer + '/' + encodeURIComponent(id);
    const remove = request(server).delete(prefix + '/upload' + key);
    if (token) {
      remove.set('Authorization', token);
    }
    const requests = [
      request(server).get(prefix + '/download' + key),
      request(server).get(prefix + '/thumbnail' + key),
      remove,
    ];
    if (!prefix) {
      requests.push(request(server).get('/thumbnail/large' + key));
    }
    if (status === 400) {
      const claim = prefix + '/transfer/' + transfer + '/claim/' + encodeURIComponent(id);
      requests.push(request(server).delete(claim), request(server).post(claim + '/confirm'));
    }
    for (const pending of requests) {
      const response = await pending.expect(status);
      if (status === 400) {
        expect(response.body).toEqual({
          statusCode: 400, message: 'Expected a lowercase file UUID v4', error: 'Bad Request',
        });
      }
    }
  }

  it.each(['', secure])('rejects malformed file UUIDs before accessing storage (%s)', async mode => {
    await start();
    for (const invalid of invalidFileUuids) {
      await expectUnavailable(mode, uuid, invalid, 400);
    }
    expect(await readdir(root)).toEqual([]);
  });

  it.each(['', secure])('scopes each file UUID to one publication, mode and transfer (%s)', async mode => {
    await start();
    const auth = await create(mode);
    const otherTransfer = randomUUID();
    const otherAuth = await create(mode, otherTransfer);
    const otherMode = mode ? '' : secure;
    const otherModeAuth = await create(otherMode);
    const filename = mode ? encrypted() : 'photo.png';
    const bytes = mode ? randomBytes(50) : await png();
    const preview = randomBytes(41);
    const send = () => {
      const pending = upload(mode, auth, bytes, filename);
      if (mode) {
        pending.attach('thumbnail', preview, filename);
      }
      return pending.expect(200);
    };
    const first = (await send()).body;
    expect(first.uuid).toMatch(uuidV4);
    expect(first.filename).toBe(filename);
    for (const invalid of [
      missingFileUuid.replace('-47f3-', '-17f3-'),
      missingFileUuid.replace('-8d51-', '-cd51-'),
      mode ? filename : Buffer.from(filename).toString('base64url'),
    ]) {
      await expectUnavailable(mode, uuid, invalid, 400, auth);
    }
    await expectUnavailable(mode, otherTransfer, first.uuid, 404, otherAuth);
    await expectUnavailable(otherMode, uuid, first.uuid, 404, otherModeAuth);
    await request(server).delete(mode + '/upload/' + uuid + '/' + first.uuid)
      .set('Authorization', otherAuth).expect(401);
    const list = mode + '/download/' + uuid;
    await request(server).get(list).expect(200, { files: [first] });
    const saved = (await send()).body;
    expect(saved.uuid).toMatch(uuidV4);
    expect(saved.uuid).not.toBe(first.uuid);
    expect(saved).toMatchObject({
      filename, burn: false, size: bytes.length, expiresAt: expect.any(String),
      thumbnailUrl: mode + '/thumbnail/' + uuid + '/' + saved.uuid,
      thumbnailLargeUrl: mode ? null : '/thumbnail/large/' + uuid + '/' + saved.uuid,
    });
    await expectUnavailable(mode, uuid, first.uuid, 404, auth);
    await request(server).get(list).expect(200, { files: [saved] });
    expect((await request(server).get(list + '/' + saved.uuid).expect(200)).body).toEqual(bytes);
    const thumbnail = await request(server).get(saved.thumbnailUrl).expect(200);
    if (mode) {
      expect(thumbnail.body).toEqual(preview);
    } else {
      await request(server).get(saved.thumbnailLargeUrl).expect(200);
    }
  });

  it('publishes only the effective public settings with no credentials or transfer state', async () => {
    await start({
      MAX_FILE_BYTES: 9876543,
      MAX_FILES_PER_TRANSFER: 23,
      MAX_TRANSFER_BYTES: 12345678,
      UPLOAD_RETENTION_MINUTES: 45,
      MAX_STORAGE_BYTES: 987654321,
    });
    const response = await request(server).get('/environment')
      .expect('Cache-Control', 'no-store')
      .expect('X-Content-Type-Options', 'nosniff')
      .expect(200, {
        maxFileBytes: 9876543,
        maxFilesPerTransfer: 23,
        maxTransferBytes: 12345678,
        uploadRetentionMinutes: 45,
      });
    expect(response.headers['transfer-expires-at']).toBeUndefined();
    await request(server).get('/environment').send({ unexpected: true }).expect(400);
  });

  it.each(['', secure])('limits creation without throttling reads or the other mode (%s)', async mode => {
    await start();
    const transfer = mode + '/transfer/' + uuid;
    await create(mode);
    for (let i = 1; i < 30; i++) {
      await request(server).put(transfer).expect(409);
    }
    await request(server).put(transfer).expect(429).expect('Retry-After', /\d+/);
    await request(server).put(mode + '/transfer/' + randomUUID())
      .set('X-Forwarded-For', '192.0.2.10').expect(201);
    await request(server).get(mode + '/download/' + uuid).expect(200);
    await create(mode ? '' : secure);
  });

  it.each(['', secure])('renews access only for successful operations by the active sender (%s)', async mode => {
    await start();
    const startTime = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startTime);
    const auth = await create(mode);
    const wrong = await create(mode, randomUUID());
    const listing = mode + '/download/' + uuid;
    const manifest = '/secure/manifest/' + uuid;
    if (mode) {
      await request(server).put(manifest).set('Authorization', auth).send(manifestFixture).expect(201);
    }
    const old = await uploadWithPreview(mode, auth);
    const read = () => access(mode);
    const original = await read();
    const filename = mode ? encrypted() : 'sample.txt';
    let fileUuid = '';
    const send = (token: string) => upload(mode, token, randomBytes(50), filename);

    clock.mockReturnValue(startTime + 10_000);
    await request(server).get(listing).expect(200);
    await request(server).get(listing).set('Authorization', wrong).expect(401);
    await send(wrong).expect(401);
    expect(await read()).toEqual(original);

    for (const elapsed of [20_000, 40_000]) {
      clock.mockReturnValue(startTime + elapsed);
      fileUuid = (await send(auth).expect(200)).body.uuid;
      expect(await read()).toEqual({ ...original, expiresAt: Date.now() + hour });
    }

    const routes = [listing, listing + '/' + old, mode + '/thumbnail/' + uuid + '/' + old];
    routes.push(mode ? manifest : '/thumbnail/large/' + uuid + '/' + old);
    for (const route of routes) {
      clock.mockReturnValue(Date.now() + 10_000);
      await request(server).get(route).set('Authorization', auth)
        .expect(200).expect('Transfer-Expires-At', new Date(Date.now() + hour).toISOString());
      expect(await read()).toEqual({ ...original, expiresAt: Date.now() + hour });
    }

    const renewed = await read();
    const remove = (name: string) =>
      request(server).delete(mode + '/upload/' + uuid + '/' + name).set('Authorization', auth);
    clock.mockReturnValue(original.expiresAt);
    await remove(old).expect(404);
    expect(await read()).toEqual(renewed);
    await request(server).get(listing + '/' + fileUuid).set('Authorization', auth).expect(200);
    expect((await read()).expiresAt).toBe(startTime + 2 * hour);
    clock.mockReturnValue(startTime + hour + 10_000);
    await remove(fileUuid).expect(204);
    const deadline = Date.now() + hour;
    expect((await read()).expiresAt).toBe(deadline);
    clock.mockReturnValue(deadline);
    await send(auth).expect(404);
    expect((await read()).expiresAt).toBe(deadline);
  });

  it.each(['', secure])('reports the current deadline without renewing it on a status check (%s)', async mode => {
    await start();
    const startTime = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startTime);
    const url = mode + '/transfer/' + uuid.toUpperCase();
    const initial = new Date(startTime + hour).toISOString();
    await request(server).head(url).expect(404);
    const created = await request(server).put(url).expect(201).expect('Transfer-Expires-At', initial);
    expect(created.body.expiresAt).toBe(initial);
    const auth = 'Bearer ' + created.body.writeToken;
    clock.mockReturnValue(startTime + 10_000);
    await request(server).head(url).set('Authorization', auth).expect(204)
      .expect('Cache-Control', 'no-store').expect('Transfer-Expires-At', initial)
      .expect('Access-Control-Expose-Headers', /Transfer-Expires-At, Date/);
    const uploaded = await upload(mode, auth, randomBytes(50), mode ? encrypted() : 'file.txt')
      .expect(200).expect('Transfer-Expires-At', new Date(Date.now() + hour).toISOString());
    clock.mockReturnValue(startTime + 15_000);
    await request(server).get(mode + '/download/' + uuid).set('Authorization', auth)
      .expect(200).expect('Transfer-Expires-At', new Date(Date.now() + hour).toISOString());
    clock.mockReturnValue(startTime + 20_000);
    const renewed = new Date(Date.now() + hour).toISOString();
    await request(server).delete(mode + '/upload/' + uuid + '/' + uploaded.body.uuid)
      .set('Authorization', auth).expect(204).expect('Transfer-Expires-At', renewed);
    clock.mockReturnValue(startTime + hour);
    await request(server).head(url).expect(204).expect('Transfer-Expires-At', renewed);
    clock.mockReturnValue(Date.parse(renewed));
    const expired = await request(server).head(url).set('Authorization', auth).expect(404);
    expect(expired.headers['transfer-expires-at']).toBeUndefined();
  });

  it.each(['', secure])('protects error and preview responses and lists lowercase URLs (%s)', async mode => {
    await start();
    const list = mode + '/download/' + uuid.toUpperCase();
    await request(server).get(list).expect(404)
      .expect('Cache-Control', 'no-store').expect('X-Content-Type-Options', 'nosniff');
    await request(server).put(mode + '/transfer/' + uuid).send({ unexpected: true }).expect(400)
      .expect('Cache-Control', 'no-store').expect('X-Content-Type-Options', 'nosniff');
    const fileUuid = await uploadWithPreview(mode, await create(mode));
    const response = await request(server).get(list).expect(200)
      .expect('Cache-Control', 'no-store').expect('X-Content-Type-Options', 'nosniff');
    const small = mode + '/thumbnail/' + uuid + '/' + fileUuid;
    const large = mode ? null : '/thumbnail/large/' + uuid + '/' + fileUuid;
    expect(response.body.files[0]).toMatchObject({ thumbnailUrl: small, thumbnailLargeUrl: large });
    const original = await request(server).get(list + '/' + fileUuid).expect(200)
      .expect('Content-Type', 'application/octet-stream');
    expect(original.headers['content-length']).toBe(String(original.body.length));
    expect(original.headers['content-disposition']).toBe(mode ? undefined : 'attachment; filename=photo.png');
    for (const path of [small, ...(large ? [large] : [])]) {
      const preview = await request(server).get(path).expect(200)
        .expect('Content-Type', mode ? 'application/octet-stream' : 'image/webp')
        .expect('Cache-Control', 'no-store').expect('X-Content-Type-Options', 'nosniff');
      expect(preview.headers['content-length']).toBe(String(preview.body.length));
      expect(preview.headers['content-disposition']).toBe(mode ? undefined : 'inline');
    }
    if (mode) {
      await request(server).get('/secure/thumbnail/large/' + uuid + '/' + fileUuid).expect(404);
    } else {
      await request(server).get('/manifest/' + uuid).expect(404);
    }
  });

  it.each(['', secure])('closes an unserved download when the transfer expires while opening it (%s)', async mode => {
    await start();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const auth = await create(mode);
    const manager = mode ? transfers.secure : transfers.standard;
    const fileUuid = await uploadWithPreview(mode, auth);
    const opened = vi.spyOn(fileSystem, 'streamRegularFile');
    const reserve = manager.delivery.claim.bind(manager.delivery);
    vi.spyOn(manager.delivery, 'claim').mockImplementationOnce(async (...args) => {
      const claim = await reserve(...args);
      clock.mockReturnValue(now + hour);
      return claim;
    });
    await expect(manager.reader.download(uuid, fileUuid)).rejects.toMatchObject({ status: 404 });
    const { stream } = await opened.mock.results[0].value;
    expect(withDatabase(db => db.prepare('SELECT 1 FROM delivery_claims').get())).toBeUndefined();
    expect(stream.destroyed).toBe(true);
    await request(server).get(mode + '/download/' + uuid).set('Authorization', auth).expect(404);
  });

  it.each(['', secure])('rejects missing or extra upload path segments before parsing (%s)', async mode => {
    await start();
    const route = mode + '/upload';
    const missing = { statusCode: 404, message: 'Upload route not found', error: 'Not Found' };
    await request(server).post(route).send({ uuid }).expect(404, missing);
    for (const path of [route, route + '/', route + '/' + uuid + '/extra']) {
      await request(server).post(path).type('json').send('{"invalid":').expect(404, missing)
        .expect('Cache-Control', 'no-store').expect('X-Content-Type-Options', 'nosniff');
    }
    await request(server).post(route).attach('file', Buffer.alloc(41), 'file').expect(404, missing);
    expect(transfers.limits.budget.used).toBe(0);
  });

  it.each(['', secure])('reports the same missing preview error for an active transfer (%s)', async mode => {
    await start();
    const auth = await create(mode);
    const uploaded = await upload(mode, auth, Buffer.alloc(mode ? 41 : 0), mode ? encrypted() : 'empty').expect(200);
    const fileUuid = uploaded.body.uuid;
    const preview = mode + '/thumbnail/' + uuid + '/' + fileUuid;
    const missing = { statusCode: 404, message: 'Thumbnail not found', error: 'Not Found' };
    await request(server).get(preview).expect(404, missing);
    await request(server).get(mode + '/download/' + uuid + '/' + fileUuid).expect(200);
    await request(server).delete(mode + '/upload/' + uuid + '/' + fileUuid).set('Authorization', auth).expect(204);
    await request(server).get(preview).expect(404, missing);
  });

  it('ignores empty Secure preview parts on initial upload and replacement', async () => {
    await start({ MAX_FILE_BYTES: 1 });
    const auth = await create(secure);
    const name = encrypted();
    const { thumbs, staging } = layout(secure);
    const send = (file: Buffer, thumbnail: Buffer) =>
      upload(secure, auth, file, name).attach('thumbnail', thumbnail, name).expect(200);
    const noPreview = async (bytes: Buffer) => {
      const list = await request(server).get('/secure/download/' + uuid).expect(200);
      expect(list.body.files).toEqual([expect.objectContaining({ filename: name, thumbnailUrl: null })]);
      const fileUuid = list.body.files[0].uuid;
      const file = await request(server).get('/secure/download/' + uuid + '/' + fileUuid).expect(200);
      expect(bytes.equals(file.body)).toBe(true);
      await request(server).get('/secure/thumbnail/' + uuid + '/' + fileUuid).expect(404);
      await expect(stat(join(thumbs, fileUuid))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readdir(staging)).toEqual([]);
      expect(transfers.limits.budget.used).toBe(await diskBytes(root));
    };
    const first = randomBytes(41);
    await send(first, Buffer.alloc(0));
    await noPreview(first);
    const large = randomBytes(1_048_618);
    const saved = await send(first, large);
    await app.close();
    await start({ MAX_FILE_BYTES: 1 });
    const restored = await request(server).get(saved.body.thumbnailUrl).expect(200);
    expect(large.equals(restored.body)).toBe(true);
    const replacement = randomBytes(42);
    await send(replacement, Buffer.alloc(0));
    await noPreview(replacement);
  });

  it.each(['', secure])('hides unpublished previews even at the expected disk paths (%s)', async mode => {
    await start();
    const auth = await create(mode);
    const name = mode ? encrypted() : 'notes.txt';
    const { body: file } = await upload(mode, auth, Buffer.alloc(50), name).expect(200);
    expect(file).toMatchObject({ thumbnailUrl: null, thumbnailLargeUrl: null });
    const folder = join(layout(mode).thumbs, file.uuid);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'thumbnail.webp'), 'unknown');
    await writeFile(join(folder, 'thumbnail-large.webp'), 'unknown');

    await request(server).get(mode + '/download/' + uuid).expect(200, { files: [file] });
    const route = '/' + uuid + '/' + file.uuid;
    await request(server).get(mode + '/thumbnail' + route).expect(404);
    if (!mode) {
      await request(server).get('/thumbnail/large' + route).expect(404);
    }
  });

  it('streams a preview that grew on disk and releases only the bytes charged to the transfer', async () => {
    await start();
    const auth = await create(secure);
    const fileUuid = await uploadWithPreview(secure, auth);
    const path = join(layout(secure).thumbs, fileUuid, 'thumbnail.webp');
    const bytes = randomBytes(1_048_618);
    await writeFile(path, bytes);
    const result = await request(server).get('/secure/thumbnail/' + uuid + '/' + fileUuid).expect(200);
    expect(bytes.equals(result.body)).toBe(true);
    await request(server).delete('/secure/upload/' + uuid + '/' + fileUuid).set('Authorization', auth).expect(204);
    expect(transfers.limits.budget.used).toBe(await diskBytes(root));
  });

  it('hides an empty Secure preview on disk and allows replacement or deletion', async () => {
    await start();
    const auth = await create(secure);
    const { directory, thumbs } = layout(secure);
    const filename = encrypted();
    const fileUuid = await uploadWithPreview(secure, auth, filename);
    const preview = join(thumbs, fileUuid, 'thumbnail.webp');
    const original = join(directory, fileUuid);
    const initial = await access(secure);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
    await writeFile(preview, Buffer.alloc(0));
    const list = await request(server).get('/secure/download/' + uuid).expect(200);
    expect(list.body.files).toEqual([expect.objectContaining({ uuid: fileUuid, thumbnailUrl: null })]);
    await request(server).get('/secure/download/' + uuid + '/' + fileUuid).expect(200);
    await request(server).get('/secure/thumbnail/' + uuid + '/' + fileUuid).set('Authorization', auth)
      .expect(404, { statusCode: 404, message: 'Thumbnail not found', error: 'Not Found' });
    expect(await access(secure)).toEqual(initial);
    const replacement = randomBytes(55);
    const saved = await upload(secure, auth, replacement, filename).attach('thumbnail', randomBytes(41), filename).expect(200);
    const current = saved.body.uuid;
    expect(current).not.toBe(fileUuid);
    await expect(stat(original)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(replacement.equals(await readFile(join(directory, current)))).toBe(true);
    await request(server).get('/secure/thumbnail/' + uuid + '/' + current).expect(200);
    expect(transfers.limits.budget.used).toBe(await diskBytes(root));
    await writeFile(join(thumbs, current, 'thumbnail.webp'), Buffer.alloc(0));
    await app.close();
    await start();
    await request(server).delete('/secure/upload/' + uuid + '/' + current).set('Authorization', auth).expect(204);
    expect(await readdir(thumbs)).toEqual([]);
    expect(await readdir(directory)).toEqual([]);
    expect(transfers.limits.budget.used).toBe(await diskBytes(root));
  });

  it.each(['', secure])('hides a resized original and releases its actual storage on deletion (%s)', async mode => {
    await start();
    const auth = await create(mode);
    const fileUuid = await uploadWithPreview(mode, auth);
    await writeFile(join(layout(mode).directory, fileUuid), randomBytes(55));

    const listing = mode + '/download/' + uuid;
    await request(server).get(listing).expect(200, { files: [] });
    await request(server).get(listing + '/' + fileUuid).expect(404);
    await request(server).get(mode + '/thumbnail/' + uuid + '/' + fileUuid).expect(404);
    await request(server).delete(mode + '/upload/' + uuid + '/' + fileUuid)
      .set('Authorization', auth).expect(204);
    expect(transfers.limits.budget.used).toBe(await diskBytes(root));
  });

  it.each([0, minimumEncryptedBytes - 1])('hides a %i-byte Secure original and its preview without blocking removal', async size => {
    await start();
    const auth = await create(secure);
    const damaged = await uploadWithPreview(secure, auth);
    const good = await uploadWithPreview(secure, auth);
    const { directory } = layout(secure);
    await writeFile(join(directory, damaged), Buffer.alloc(size));
    const initial = await access(secure);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
    const list = await request(server).get('/secure/download/' + uuid).expect(200);
    expect(list.body.files).toEqual([expect.objectContaining({ uuid: good, size: 41 })]);
    for (const route of ['/secure/download/', '/secure/thumbnail/']) {
      await request(server).get(route + uuid + '/' + damaged).set('Authorization', auth).expect(404);
      await request(server).get(route + uuid + '/' + good).expect(200);
    }
    expect(await access(secure)).toEqual(initial);
    await request(server).delete('/secure/upload/' + uuid + '/' + damaged).set('Authorization', auth).expect(204);
    expect(transfers.limits.budget.used).toBe(await diskBytes(root));
  });

  it.each(['', secure])('validates upload media before parsing or authenticating (%s)', async mode => {
    await start();
    const path = mode + '/upload/' + uuid;
    const auth = await create(mode);
    const initial = await access(mode);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    for (const token of [auth, 'Bearer invalid']) {
      const rejected = await request(server).post(path).set('Authorization', token)
        .type('json').send('{"bad":').expect(415).expect('Cache-Control', 'no-store')
        .expect('X-Content-Type-Options', 'nosniff');
      expect(rejected.headers['transfer-expires-at']).toBeUndefined();
    }
    const unsupported = { statusCode: 415, message: 'Expected uncompressed multipart/form-data' };
    await request(server).post(path).send({}).expect(415, unsupported);
    await request(server).post(path + '/').send({}).expect(415, unsupported);
    await request(server).post(path).set('Authorization', auth).set('Content-Encoding', 'gzip')
      .attach('file', randomBytes(50), mode ? encrypted() : 'plain').expect(415, unsupported);
    await request(server).post(path).attach('file', randomBytes(50), mode ? encrypted() : 'plain')
      .expect(401);
    expect(await access(mode)).toEqual(initial);
    await expect(stat(layout(mode).staging)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['', secure])('preserves the stored deadline across unsuccessful sender operations (%s)', async mode => {
    await start({ MAX_FILE_BYTES: 10 });
    const startTime = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startTime);
    const auth = await create(mode);
    const initial = await access(mode);
    const expected = new Date(startTime + hour).toISOString();
    const status = mode + '/transfer/' + uuid;
    const post = mode + '/upload/' + uuid;
    const name = mode ? encrypted() : 'missing';
    const fileUuid = missingFileUuid;
    clock.mockReturnValue(startTime + 60_000);
    await upload(mode, auth, Buffer.alloc(100), name).expect(413);
    await request(server).post(post).set('Authorization', auth).field('unexpected', 'value').expect(400);
    await request(server).post(post).set('Authorization', auth)
      .set('Content-Type', 'multipart/form-data; boundary=empty').send('--empty--\r\n').expect(400);
    await request(server).delete(post + '/' + fileUuid).set('Authorization', auth).expect(404);
    for (const route of ['/download/', '/thumbnail/']) {
      await request(server).get(mode + route + uuid + '/' + fileUuid).set('Authorization', auth).expect(404);
    }
    expect(await access(mode)).toEqual(initial);
    await request(server).head(status).expect(204).expect('Transfer-Expires-At', expected);
    clock.mockReturnValue(startTime + hour);
    await request(server).head(status).expect(404);
  });

  it.each(['', secure])('rejects unexpected request bodies before deleting or renewing (%s)', async mode => {
    await start();
    const auth = await create(mode);
    const fileUuid = await uploadWithPreview(mode, auth);
    const listing = mode + '/download/' + uuid;
    const file = mode + '/upload/' + uuid + '/' + fileUuid;
    const initial = await access(mode);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    const invalidBody = { statusCode: 400, message: 'Request body must be empty' };
    for (const route of [mode + '/transfer/' + uuid, listing, mode + '/thumbnail/' + uuid + '/' + fileUuid]) {
      await request(server).post(route).set('Authorization', auth).send({}).expect(400, invalidBody)
        .expect('Cache-Control', 'no-store').expect('X-Content-Type-Options', 'nosniff');
    }
    await request(server).delete(file).send({}).expect(400);
    await request(server).delete(file).set('Authorization', auth).send({}).expect(400);
    await request(server).get(listing).set('Authorization', auth).send({}).expect(400);
    expect(await access(mode)).toEqual(initial);
    await request(server).get(listing + '/' + fileUuid).expect(200);
  });

  it.each(['', secure])('cannot extend access by starting an upload before expiry (%s)', async mode => {
    await start();
    const startTime = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startTime);
    const auth = await create(mode);
    const manager = mode ? transfers.secure : transfers.standard;
    const { staging } = layout(mode);
    const initial = await access(mode);
    clock.mockReturnValue(startTime + hour - 1000);
    await expect(manager.upload(uuid, auth, async store => {
      await store(mode ? encrypted() : 'slow', 'original', Readable.from([randomBytes(50)]));
      expect(await access(mode)).toEqual(initial);
      clock.mockReturnValue(startTime + hour);
    })).rejects.toMatchObject({ status: 404 });
    expect(await access(mode)).toEqual(initial);
    expect(await readdir(staging)).toEqual([]);
    await request(server).head(mode + '/transfer/' + uuid).expect(404);
  });

  it.each(['', secure])('bounds each incoming part by the transfer size before publication (%s)', async mode => {
    const limit = 512;
    await start({ MAX_TRANSFER_BYTES: limit, MAX_FILE_BYTES: 4096 });
    const auth = await create(mode);
    const manager = mode ? transfers.secure : transfers.standard;
    const initial = transfers.limits.budget.used;
    let receivedLimit: number | undefined;
    await expect(manager.upload(uuid, auth, (store, maximum) => {
      receivedLimit = maximum.bytes;
      return store(mode ? encrypted() : 'file', 'original', Readable.from([Buffer.alloc(limit + 1)]));
    })).rejects.toMatchObject({ status: 413 });
    expect(receivedLimit).toBe(limit);
    expect(await readdir(layout(mode).staging)).toEqual([]);
    expect(transfers.limits.budget.used).toBe(initial);
  });

  it.each(['', secure])('blocks expired originals and previews before cleanup inside a renewed transfer (%s)', async mode => {
    await start();
    const startTime = Date.now() - 45 * 60_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startTime);
    const auth = await create(mode);
    const old = await uploadWithPreview(mode, auth);
    // The OS clock for directory timestamps is independent of the mocked application clock.
    const initial = new Date(startTime);
    await utimes(dirname(layout(mode).thumbs), initial, initial);
    const list = mode + '/download/' + uuid;
    const routes = [list + '/' + old, mode + '/thumbnail/' + uuid + '/' + old];
    if (!mode) {
      routes.push('/thumbnail/large/' + uuid + '/' + old);
    }
    clock.mockReturnValue(startTime + 45 * 60_000);
    const renewed = new Date(Date.now() + hour).toISOString();
    const recent = await uploadWithPreview(mode, auth, mode ? encrypted() : 'second.png');
    await app.close();
    await start();
    clock.mockReturnValue(startTime + hour - 1);
    const before = await request(server).get(list).expect(200).expect('Transfer-Expires-At', renewed);
    expect(before.body.files.map((file: { expiresAt: string }) => file.expiresAt))
      .toEqual([new Date(startTime + hour).toISOString(), renewed]);
    for (const url of routes) {
      await request(server).get(url).expect(200).expect('Transfer-Expires-At', renewed);
    }
    clock.mockReturnValue(startTime + hour);
    for (const url of routes) {
      await request(server).get(url).expect(404);
    }
    expect(await readdir(layout(mode).directory)).toContain(old);
    await request(server).get(list).expect('Transfer-Expires-At', renewed)
      .expect(200, { files: [before.body.files[1]] });
    await request(server).get(list + '/' + recent).expect(200);
    await request(server).get(list + '/' + old).set('Authorization', auth).expect(404);
    await request(server).head(mode + '/transfer/' + uuid).expect(204).expect('Transfer-Expires-At', renewed);
    await app.get(CleanupService).cleanup();
    expect(await readdir(layout(mode).directory)).not.toContain(old);
    await request(server).get(list + '/' + recent).expect(200);
    await request(server).get(mode + '/thumbnail/' + uuid + '/' + recent).expect(200);
    if (!mode) {
      await request(server).get('/thumbnail/large/' + uuid + '/' + recent).expect(200);
    }
  });

  it.each(['', secure])('reclaims expired originals and previews at the file limit without renewing failed deletes (%s)', async mode => {
    await start({ UPLOAD_RETENTION_MINUTES: 1, MAX_FILES_PER_TRANSFER: 1 });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const auth = await create(mode);
    if (mode) {
      await request(server).put('/secure/manifest/' + uuid).set('Authorization', auth)
        .send(manifestFixture).expect(201);
    }
    const fileUuid = await uploadWithPreview(mode, auth);
    const { directory, thumbs } = layout(mode);
    const initial = await access(mode);
    clock.mockReturnValue(Date.now() + 60_000);
    await request(server).get(mode + '/download/' + uuid).expect(200, { files: [] });
    await request(server).delete(mode + '/upload/' + uuid + '/' + fileUuid)
      .set('Authorization', auth).expect(404);
    expect(await access(mode)).toEqual(initial);
    const replacement = await uploadWithPreview(mode, auth, mode ? encrypted() : 'second.png');
    expect(await readdir(directory)).not.toContain(fileUuid);
    expect(await readdir(thumbs)).toEqual([replacement]);
    if (mode) {
      await request(server).get('/secure/manifest/' + uuid).expect(200, manifestFixture);
    }
    expect(transfers.limits.budget.used).toBe(await diskBytes(root) + (mode ? manifestBytes : 0));
  });

  it.each(['', secure])('reclaims expired bytes before rejecting a new file at the transfer limit (%s)', async mode => {
    const bytes = Buffer.alloc(84);
    await start({ UPLOAD_RETENTION_MINUTES: 1, MAX_TRANSFER_BYTES: bytes.length + (mode ? manifestBytes : 0) });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const auth = await create(mode);
    const old = await upload(mode, auth, bytes, mode ? encrypted() : 'first').expect(200);
    const oldId = old.body.uuid;
    const next = mode ? encrypted() : 'second';
    const rejection = await upload(mode, auth, bytes, next).expect(413);
    expect(rejection.body.code).toBe('TRANSFER_TOO_LARGE');
    clock.mockReturnValue(Date.now() + 60_000);
    await upload(mode, auth, bytes, next).expect(200);
    expect(await readdir(layout(mode).directory)).not.toContain(oldId);
    expect(transfers.limits.budget.used).toBe(await diskBytes(root));
  });

  it.each(['', secure])('can stage a new upload when expired files fill the shared budget (%s)', async mode => {
    const limit = 1024;
    await start({ UPLOAD_RETENTION_MINUTES: 1, MAX_STORAGE_BYTES: limit });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const auth = await create(mode);
    await request(server).get(mode + '/download/' + uuid).set('Authorization', auth).expect(200);
    const space = limit - await diskBytes(root) - (mode ? manifestBytes : 0);
    const data = Buffer.alloc(space);
    await upload(mode, auth, data, mode ? encrypted() : 'first').expect(200);
    const next = mode ? encrypted() : 'second';
    const rejection = await upload(mode, auth, data, next).expect(413);
    expect(rejection.body.code).toBe('STORAGE_FULL');
    clock.mockReturnValue(Date.now() + 60_000);
    await upload(mode, auth, data, next).expect(200);
    expect(transfers.limits.budget.available).toBe(0);
    expect(transfers.limits.budget.used).toBe(await diskBytes(root));
  });

  it.each(['', secure])('starts both deadlines at publication and lets an open download finish (%s)', async mode => {
    await start();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const auth = await create(mode);
    const manager = mode ? transfers.secure : transfers.standard;
    const bytes = randomBytes(50);
    const result = await manager.upload(uuid, auth, async store => {
      await store(mode ? encrypted() : 'slow', 'original', Readable.from([bytes]));
      clock.mockReturnValue(Date.now() + 30 * 60_000);
    });
    const deadline = Date.now() + hour;
    const expected = new Date(deadline).toISOString();
    const list = mode + '/download/' + uuid;
    const listing = await request(server).get(list).expect(200).expect('Transfer-Expires-At', expected);
    expect(listing.body.files[0].expiresAt).toBe(expected);
    clock.mockReturnValue(deadline - 1);
    const opened = await manager.reader.download(uuid, result.uuid);
    clock.mockReturnValue(deadline);
    await request(server).get(list).expect(404);
    expect(bytes.equals(await buffer(opened.stream))).toBe(true);
  });

  it.each(['', secure])('distinguishes missing and empty transfers and deletes only the selected mode (%s)', async mode => {
    await start();
    const other = mode ? '' : secure;
    const target = mode + '/transfer/' + uuid;
    const listing = mode + '/download/' + uuid;
    await request(server).get(listing).expect(404);
    const auth = await create(mode);
    const wrong = await create(other);
    await request(server).get(listing).expect(200, { files: [] });
    await uploadWithPreview(mode, auth);
    await request(server).delete(target).expect(401);
    await request(server).delete(target).set('Authorization', wrong).expect(401);
    const removed = await request(server).delete(target).set('Authorization', auth).expect(204);
    expect(removed.headers['transfer-expires-at']).toBeUndefined();
    await request(server).get(listing).expect(404);
    for (const path of [layout(mode).directory, layout(mode).thumbs]) {
      await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    await request(server).get(other + '/download/' + uuid).expect(200, { files: [] });
    expect(transfers.limits.budget.used).toBe(await diskBytes(root));
    await create(mode);
    await request(server).delete(target).set('Authorization', auth).expect(401);
  });

  it.each(['', secure])('skips linked originals during listing and cleanup and rejects direct access (%s)', async mode => {
    await start({ UPLOAD_RETENTION_MINUTES: 1 });
    const auth = await create(mode);
    const listing = mode + '/download/' + uuid;
    const filename = mode ? encrypted() : 'linked.txt';
    const saved = await upload(mode, auth, randomBytes(55), filename).expect(200);
    const id = saved.body.uuid;
    const link = join(layout(mode).directory, id);
    await rm(link);
    const target = join(root, 'outside');
    const contents = randomBytes(55);
    await writeFile(target, contents);
    await symlink(target, link, 'file');
    await request(server).get(listing).set('Authorization', auth).expect(200, { files: [] });
    await request(server).get(listing + '/' + id).expect(404);
    await request(server).delete(mode + '/upload/' + uuid + '/' + id).set('Authorization', auth).expect(404);
    await upload(mode, auth, randomBytes(55), filename).expect(404);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await app.get(CleanupService).cleanup();
    expect(log.mock.calls).toEqual([['Unable to reclaim expired upload']]);
    expect(await app.get(FileMetadataStore).find(mode ? 'secure' : 'standard', uuid, id)).toMatchObject({ filename });
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(contents.equals(await readFile(target))).toBe(true);
  });

  it.each(['', secure])('blocks all reads at the sender deadline before cleanup (%s)', async mode => {
    await start();
    const auth = await create(mode);
    const fileUuid = await uploadWithPreview(mode, auth);
    const routes = [mode + '/download/' + uuid, mode + '/download/' + uuid + '/' + fileUuid,
      mode + '/thumbnail/' + uuid + '/' + fileUuid];
    if (!mode) {
      routes.push('/thumbnail/large/' + uuid + '/' + fileUuid);
    }
    for (const url of routes) {
      await request(server).get(url).expect(200);
    }
    const { directory } = layout(mode);
    vi.spyOn(Date, 'now').mockReturnValue((await access(mode)).expiresAt);
    for (const url of routes) {
      await request(server).get(url).expect(404);
      await request(server).get(url).set('Authorization', auth).expect(404);
    }
    expect(await readdir(directory)).toContain(fileUuid);
  });

  it('enforces one active transfer limit even for empty groups and releases it after deletion', async () => {
    await start({ MAX_ACTIVE_TRANSFERS: 2 });
    const auth = await create('');
    await create(secure);
    await app.close();
    await start({ MAX_ACTIVE_TRANSFERS: 2 });
    for (const mode of ['', secure]) {
      const rejection = await request(server).put(mode + '/transfer/' + randomUUID()).expect(503);
      expect(rejection.body.code).toBe('TRANSFER_LIMIT_REACHED');
    }
    await request(server).delete('/transfer/' + uuid).set('Authorization', auth).expect(204);
    await create(secure, randomUUID());
  });

  it.each(['', secure])('rejects oversize uploads before the client finishes sending (%s)', async mode => {
    await start({ MAX_FILE_BYTES: 5, MAX_TRANSFER_BYTES: 512, MAX_CONCURRENT_UPLOADS: 1 });
    const limit = mode ? 46 : 5;
    const auth = await create(mode);
    const name = mode ? encrypted() : 'sample';
    const initial = transfers.limits.budget.used;
    const url = (await app.getUrl()) + mode + '/upload/' + uuid;
    const part = filePart(name);

    const bodies = [undefined, part + 'x'.repeat(4096), 'x'.repeat(70 * 1024)];
    if (mode === secure) {
      // Both parts fit separately. Together they exceed the space left after the manifest.
      const original = part + 'x'.repeat(limit);
      const preview = filePart(name, 'thumbnail') +
        'x'.repeat(512 - manifestBytes - limit + 1);
      bodies.push(original + '\r\n' + preview, preview + '\r\n' + original);
    }
    // Deliberately leave the request open. Waiting for the body or a final boundary would hang.
    for (const body of bodies) {
      const client = openUpload(url, auth, {
        connection: 'keep-alive',
        length: body === undefined ? 1_000_000 : undefined,
      });
      client.setTimeout(3000, () => client.destroy(new Error('Upload was not rejected early')));
      try {
        const reply = once(client, 'response');
        if (body === undefined) {
          client.flushHeaders();
        } else {
          client.write(body);
        }
        const [response] = await reply;
        expect(response.statusCode).toBe(413);
        expect(response.headers.connection).toBe('keep-alive');
        expect(response.headers['transfer-expires-at']).toBeUndefined();
        expect(JSON.parse((await buffer(response)).toString())).toMatchObject({ statusCode: 413 });
      } finally {
        client.destroy();
      }
      expect(transfers.limits.budget.used).toBe(initial);
      expect(await readdir(layout(mode).staging)).toEqual([]);
    }
    await upload(mode, auth, Buffer.alloc(limit), name).expect(200);
    expect(transfers.limits.budget.used).toBe(await diskBytes(root));
  });

  it.each(['', secure])('delivers 413 while a proxy keeps sending a rejected upload (%s)', async mode => {
    await start({ MAX_FILE_BYTES: 5, MAX_CONCURRENT_UPLOADS: 1 });
    const auth = await create(mode);
    const name = mode ? encrypted() : 'sample';
    const initial = transfers.limits.budget.used;
    // Standard rejects the declared length. Secure detects the oversized original while staging.
    const first = filePart(name) + 'x'.repeat(4096);
    const rest = 'x'.repeat(256 * 1024) + endMultipart;
    const client = openUpload((await app.getUrl()) + mode + '/upload/' + uuid, auth, {
      length: Buffer.byteLength(first + rest),
    });
    client.setTimeout(3000, () => client.destroy(new Error('Upload response stalled')));
    try {
      const reply = once(client, 'response');
      client.write(first);
      const [response] = await reply;
      expect(response.statusCode).toBe(413);
      expect(response.headers['content-type']).toMatch(/^application\/json/);
      expect(response.headers['transfer-expires-at']).toBeUndefined();
      expect(transfers.limits.budget.used).toBe(initial);
      expect(await readdir(layout(mode).staging)).toEqual([]);
      await upload(mode, auth, Buffer.alloc(mode ? 46 : 5), name).expect(200);

      expect(client.destroyed).toBe(false);
      const sent = once(client, 'finish');
      client.end(rest);
      const [body] = await Promise.all([buffer(response), sent]);
      expect(JSON.parse(body.toString())).toMatchObject({ statusCode: 413, code: 'FILE_TOO_LARGE' });
    } finally {
      client.destroy();
    }
    expect(transfers.limits.budget.used).toBe(await diskBytes(root));
  });

  it.each(['', secure])('applies file size, count and replacement limits (%s)', async mode => {
    await start({ MAX_FILE_BYTES: 5, MAX_FILES_PER_TRANSFER: 1 });
    const limit = mode ? 46 : 5;
    const name = mode ? encrypted() : 'first';
    const next = mode ? encrypted() : 'second';
    const auth = await create(mode);
    const longName = await upload(mode, auth, Buffer.alloc(limit), 'x'.repeat(256)).expect(400);
    expect(longName.body.code).toBe('FILENAME_TOO_LONG');
    const oversized = await upload(mode, auth, Buffer.alloc(limit + 1), name).expect(413);
    expect(oversized.body).toMatchObject({ statusCode: 413, code: 'FILE_TOO_LARGE' });
    const first = await upload(mode, auth, Buffer.alloc(limit), name).expect(200);
    const response = await upload(mode, auth, Buffer.alloc(limit - 1), name).expect(200);
    expect(response.body.uuid).not.toBe(first.body.uuid);
    await request(server).delete(mode + '/upload/' + uuid + '/' + first.body.uuid)
      .set('Authorization', auth).expect(404);
    await request(server).get(mode + '/download/' + uuid + '/' + response.body.uuid).expect(200);
    const tooMany = await upload(mode, auth, Buffer.alloc(limit), next).expect(413);
    expect(tooMany.body.code).toBe('FILE_COUNT_EXCEEDED');
    await request(server).delete(mode + '/upload/' + uuid + '/' + response.body.uuid)
      .set('Authorization', auth).expect(204);
    await upload(mode, auth, Buffer.alloc(limit), next).expect(200);
    expect(transfers.limits.budget.used).toBe(await diskBytes(root));
  });

  it.each(['', secure])('keeps existing originals and previews readable after lowering the upload limit (%s)', async mode => {
    const photo = await png();
    await start({ MAX_FILE_BYTES: photo.length });
    const auth = await create(mode);
    const name = mode ? encrypted() : 'photo.png';
    const bytes = mode ? randomBytes(photo.length + 41) : photo;
    const pending = upload(mode, auth, bytes, name);
    if (mode) {
      pending.attach('thumbnail', randomBytes(41), name);
    }
    const uploaded = await pending.expect(200);
    const fileUuid = uploaded.body.uuid;
    expect(fileUuid).toMatch(uuidV4);
    await app.close();
    await start({ MAX_FILE_BYTES: photo.length - 1 });
    await upload(mode, auth, bytes, name).expect(413);
    const list = mode + '/download/' + uuid;
    const listing = await request(server).get(list).expect(200);
    expect(listing.body.files).toEqual([uploaded.body]);
    expect(uploaded.body.size).toBe(bytes.length);
    const file = await request(server).get(list + '/' + fileUuid).expect(200);
    expect(bytes.equals(file.body)).toBe(true);
    await request(server).get(mode + '/thumbnail/' + uuid + '/' + fileUuid).expect(200);
    await request(server).delete(mode + '/upload/' + uuid + '/' + fileUuid)
      .set('Authorization', auth).expect(204);
    await request(server).get(list + '/' + fileUuid).expect(404);
  });

  it('includes both generated previews in the Standard transfer size limit', async () => {
    const photo = await png();
    await start({ MAX_TRANSFER_BYTES: photo.length });
    const standardAuth = await create('');
    await upload('', standardAuth, photo, 'picture.png').expect(413);
    await upload('', standardAuth, Buffer.alloc(photo.length), 'plain').expect(200);
    await upload('', standardAuth, Buffer.alloc(1), 'extra').expect(413);
    expect(transfers.limits.budget.used).toBe(await diskBytes(root));
  });

  it.each([true, false])('counts encrypted previews and reserves space for a manifest, published first = %s', async first => {
    await start({ MAX_TRANSFER_BYTES: manifestBytes + 84 });
    const secureAuth = await create(secure);
    const publish = () => request(server).put('/secure/manifest/' + uuid)
      .set('Authorization', secureAuth).send(manifestFixture);
    if (first) {
      await publish().expect(201);
    }
    const filename = encrypted();
    await upload(secure, secureAuth, Buffer.alloc(44), filename)
      .attach('thumbnail', Buffer.alloc(41), filename).expect(413);
    await upload(secure, secureAuth, Buffer.alloc(43), filename)
      .attach('thumbnail', Buffer.alloc(41), filename).expect(200);
    await publish().expect(first ? 204 : 201);
    expect(transfers.limits.budget.reserved).toBe(0);
    expect(transfers.limits.budget.used).toBe(await diskBytes(root) + manifestBytes);
  });

  it('preserves unpublished manifest space across modes and restarts at the shared limit', async () => {
    const settings = { MAX_STORAGE_BYTES: 1024 };
    await start(settings);
    const standardAuth = await create('');
    const secureAuth = await create(secure);
    const free = settings.MAX_STORAGE_BYTES - await diskBytes(root) - manifestBytes;
    await upload('', standardAuth, Buffer.alloc(free + 1), 'full').expect(413);
    await upload('', standardAuth, Buffer.alloc(free), 'full').expect(200);
    await app.close();
    await start(settings);
    const { budget } = transfers.limits;
    expect(budget.available).toBe(0);
    expect(budget.reserved).toBe(manifestBytes);
    await request(server).put('/secure/transfer/' + randomUUID()).expect(413);
    await upload('', standardAuth, Buffer.alloc(1), 'extra').expect(413);
    for (const status of [201, 204]) {
      await request(server).put('/secure/manifest/' + uuid).set('Authorization', secureAuth)
        .send(manifestFixture).expect(status);
      expect(budget.used).toBe(settings.MAX_STORAGE_BYTES);
      expect(budget.reserved).toBe(0);
    }
    expect(budget.used).toBe(await diskBytes(root) + manifestBytes);
  });

  it.each([
    { MAX_TRANSFER_BYTES: manifestBytes - 1 },
    { MAX_STORAGE_BYTES: manifestBytes - 1 },
  ])('rejects creation if the manifest cannot fit without consuming a transfer slot (%o)', async limits => {
    await start({ ...limits, MAX_ACTIVE_TRANSFERS: 1 });
    await request(server).put('/secure/transfer/' + uuid).expect(413);
    expect(transfers.limits.budget.reserved).toBe(0);
    expect(transfers.limits.budget.used).toBe(0);
    await create('');
  });

  it('releases an unpublished manifest reservation on deletion', async () => {
    await start();
    const auth = await create(secure);
    expect(transfers.limits.budget.reserved).toBe(manifestBytes);
    await request(server).delete('/secure/transfer/' + uuid).set('Authorization', auth).expect(204);
    expect(transfers.limits.budget.reserved).toBe(0);
    expect(transfers.limits.budget.used).toBe(await diskBytes(root));
  });

  it('counts every stored file in a shared budget, restores it and permits deletion at capacity', async () => {
    const settings = { MAX_STORAGE_BYTES: 2048 };
    await start(settings);
    const standardAuth = await create('');
    const secureAuth = await create(secure);
    await uploadWithPreview('', standardAuth);
    await uploadWithPreview(secure, secureAuth);
    await request(server).put('/secure/manifest/' + uuid).set('Authorization', secureAuth)
      .send(manifestFixture).expect(201);
    const used = await diskBytes(root) + manifestBytes;
    expect(transfers.limits.budget.used).toBe(used);
    const free = settings.MAX_STORAGE_BYTES - used;
    await upload('', standardAuth, Buffer.alloc(free + 1), 'full').expect(413);
    expect(transfers.limits.budget.used).toBe(used);
    await upload('', standardAuth, Buffer.alloc(free), 'full').expect(200);
    await app.close();
    await start(settings);
    expect(transfers.limits.budget.used).toBe(settings.MAX_STORAGE_BYTES);
    await request(server).put('/transfer/' + randomUUID()).expect(201);
    await upload(secure, secureAuth, Buffer.alloc(41), encrypted()).expect(413);
    await request(server).head('/transfer/' + uuid).expect(204);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    await request(server).get('/download/' + uuid).set('Authorization', standardAuth)
      .expect(200).expect('Transfer-Expires-At', new Date(Date.now() + hour).toISOString());
    await request(server).delete('/transfer/' + uuid).set('Authorization', standardAuth).expect(204);
    await upload(secure, secureAuth, Buffer.alloc(41), encrypted()).expect(200);
    expect(transfers.limits.budget.used).toBe(await diskBytes(root) + manifestBytes);
  });

  it('shares upload slots and protects a streaming Standard upload during scheduled cleanup', async () => {
    await start({ MAX_CONCURRENT_UPLOADS: 1, UPLOAD_RETENTION_MINUTES: 1 });
    const standardAuth = await create('');
    const secureAuth = await create(secure);
    // Keep both transfers active beyond the one-minute staging cleanup window.
    await request(server).get('/download/' + uuid).set('Authorization', standardAuth).expect(200);
    await request(server).get('/secure/download/' + uuid).set('Authorization', secureAuth).expect(200);
    const original = await access(secure);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    const stream = new PassThrough();
    const initial = transfers.limits.budget.used;
    const writing = transfers.standard.upload(uuid, standardAuth, store => store('pending', 'original', stream));
    stream.write(Buffer.alloc(20));
    await once(stream, 'resume');
    await vi.waitFor(() => expect(transfers.limits.budget.used).toBe(initial + 20));
    const busy = await upload(secure, secureAuth, Buffer.alloc(41), encrypted()).expect(503);
    expect(busy.body.code).toBe('UPLOAD_LIMIT_REACHED');
    expect(await access(secure)).toEqual(original);
    clock.mockReturnValue(Date.now() + 61_000);
    await app.get(CleanupService).cleanup();
    stream.end();
    await writing;
    await upload(secure, secureAuth, Buffer.alloc(41), encrypted()).expect(200);
    expect(transfers.limits.budget.used).toBe(await diskBytes(root));
  });

  it.each(['', secure])('preserves exact deadlines when retention changes on restart (%s)', async mode => {
    await start({ UPLOAD_RETENTION_MINUTES: 15 });
    const key = mode ? 'secure' : 'standard';
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const auth = await create(mode);
    const filename = mode ? encrypted() : 'photo.png';
    const first = await uploadWithPreview(mode, auth, filename);
    const directory = layout(mode).directory;
    const touched = new Date(now - hour);
    expect(basename(directory)).toBe(uuid);
    expect(await readdir(directory)).toEqual([first]);
    const previews = join(layout(mode).thumbs, first);
    const stored = withDatabase(db => ({
      transfer: db.prepare('SELECT * FROM transfers WHERE mode = ? AND uuid = ?').get(key, uuid)!,
      file: db.prepare('SELECT * FROM files WHERE uuid = ?').get(first)!,
    }), { readOnly: true });
    expect(stored.transfer).toMatchObject({
      id: expect.any(Number), uuid, mode: key, created_at: now, expires_at: now + hour,
      receive_id: null, manifest_json: null, token_digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(stored.file).toEqual({
      burn: 0,
      id: expect.any(Number), transfer_id: stored.transfer['id'], uuid: first,
      filename,
      thumbnail_bytes: (await stat(join(previews, 'thumbnail.webp'))).size,
      thumbnail_large_bytes: mode ? 0 : (await stat(join(previews, 'thumbnail-large.webp'))).size,
      size_bytes: (await stat(join(directory, first))).size, created_at: now, expires_at: now + 900_000,
    });
    const bytes = await readFile(join(directory, first));
    await utimes(join(directory, first), touched, touched);
    await app.close();
    await start({ UPLOAD_RETENTION_MINUTES: 1 });
    const metadata = app.get(FileMetadataStore);
    expect(transfers.standard.storage.metadata).toBe(metadata);
    expect(transfers.secure.storage.metadata).toBe(metadata);
    const original = await metadata.available(key, uuid, first);
    expect(original).toEqual({
      id: stored.file['id'], uuid: first, filename, burn: false, size: bytes.length,
      thumbnailBytes: stored.file['thumbnail_bytes'],
      thumbnailLargeBytes: stored.file['thumbnail_large_bytes'],
      createdAt: now, expiresAt: now + 900_000,
    });
    clock.mockReturnValue(now + 10_000);
    const second = await uploadWithPreview(mode, auth, mode ? encrypted() : 'newer.png');
    const list = mode + '/download/' + uuid;
    expect((await request(server).get(list).expect(200)).body.files.map((file: { uuid: string }) => file.uuid))
      .toEqual([first, second]);
    clock.mockReturnValue(now + 70_000);
    expect(await metadata.files(key, uuid, Date.now())).toEqual([original]);
    expect(await metadata.files(key, uuid)).toHaveLength(2);
    await request(server).get(list + '/' + second).expect(404);
    await request(server).get(mode + '/thumbnail/' + uuid + '/' + second).expect(404);
    expect(await readdir(directory)).toContain(second);
    await app.get(CleanupService).cleanup();
    expect(await metadata.find(key, uuid, second)).toBeUndefined();
    expect(await readdir(directory)).not.toContain(second);
    await expect(stat(join(layout(mode).thumbs, second))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await request(server).get(list + '/' + first).expect(200)).body).toEqual(bytes);
    await request(server).get(mode + '/thumbnail/' + uuid + '/' + first).expect(200);
    expect(transfers.limits.budget.used).toBe(await diskBytes(root));
    await request(server).delete(mode + '/transfer/' + uuid).set('Authorization', auth).expect(204);
    expect(await metadata.files(key, uuid)).toEqual([]);
  }, 15_000);

  it.each(['', secure])('preserves the original and previews when a replacement cannot be indexed (%s)', async mode => {
    await start();
    const auth = await create(mode);
    const filename = mode ? encrypted() : 'photo.png';
    const id = await uploadWithPreview(mode, auth, filename);
    const { directory, thumbs } = layout(mode);
    const original = await readFile(join(directory, id));
    const { headers } = await request(server).get(mode + '/download/' + uuid + '/' + id).expect(200);
    const preview = await readFile(join(thumbs, id, 'thumbnail.webp'));
    const used = transfers.limits.budget.used;
    const deadline = await access(mode);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    withDatabase(db => db.exec(`
      CREATE TRIGGER reject_file BEFORE INSERT ON files
      BEGIN SELECT RAISE(ABORT, 'private database failure'); END
    `));
    try {
      const response = mode
        ? await upload(mode, auth, randomBytes(50), filename).attach('thumbnail', randomBytes(41), filename).expect(503)
        : await upload(mode, auth, await png(), 'photo.png').expect(503);
      expect(response.text).not.toContain('private database failure');
    } finally {
      withDatabase(db => db.exec('DROP TRIGGER reject_file'));
    }
    expect(await access(mode)).toEqual(deadline);
    expect(await app.get(FileMetadataStore).find(mode ? 'secure' : 'standard', uuid, id)).toMatchObject({ filename });
    expect(await readdir(directory)).toEqual([id]);
    expect(await readdir(thumbs)).toEqual([id]);
    await request(server).post(mode + '/transfer/' + uuid + '/claim/' + id + '/confirm')
      .set('X-Snap-Copy-Claim', headers['x-snap-copy-claim']).expect(200, { burned: false });
    expect((await request(server).get(mode + '/download/' + uuid + '/' + id).expect(200)).body).toEqual(original);
    expect((await request(server).get(mode + '/thumbnail/' + uuid + '/' + id).expect(200)).body).toEqual(preview);
    expect(transfers.limits.budget.used).toBe(used);
    expect(used).toBe(await diskBytes(root));
  });

  it.each(['', secure])('fails closed when the metadata provider is unavailable (%s)', async mode => {
    await start();
    const auth = await create(mode);
    const fileUuid = await uploadWithPreview(mode, auth);
    await app.get(FileMetadataStore).onApplicationShutdown();
    await request(server).head(mode + '/transfer/' + uuid).expect(503);
    const id = randomUUID();
    await request(server).put(mode + '/transfer/' + id).expect(503);
    await expect(stat(join(dirname(layout(mode).directory), id))).rejects.toMatchObject({ code: 'ENOENT' });
    if (mode) {
      await request(server).get('/secure/manifest/' + uuid).expect(503);
      await request(server).put('/secure/manifest/' + uuid).set('Authorization', auth).send(manifestFixture).expect(503);
    }
    const list = mode + '/download/' + uuid;
    for (const path of [list, list + '/' + fileUuid, mode + '/thumbnail/' + uuid + '/' + fileUuid]) {
      await request(server).get(path).expect(503);
    }
    await upload(mode, auth, Buffer.alloc(50), mode ? encrypted() : 'new').expect(503);
  });

  describe('startup recovery', () => {
    beforeEach(() => start());

    it.each(['', secure])('retains a later file deadline when transfer access ends (%s)', async mode => {
      const now = Date.now();
      const auth = await create(mode);
      const fileUuid = await uploadWithPreview(mode, auth);
      const path = join(layout(mode).directory, fileUuid);
      const deadline = now + 60_000;
      await app.close();
      withDatabase(db => db.prepare('UPDATE transfers SET expires_at = ? WHERE uuid = ?').run(deadline, uuid));
      const clock = vi.spyOn(Date, 'now').mockReturnValue(deadline);
      await start();
      await request(server).get(mode + '/download/' + uuid + '/' + fileUuid).expect(404);
      await app.get(CleanupService).cleanup();
      expect(await app.get(FileMetadataStore).find(mode ? 'secure' : 'standard', uuid, fileUuid)).toBeDefined();
      expect((await stat(path)).isFile()).toBe(true);
      clock.mockReturnValue(now + hour + 60_000);
      await app.get(CleanupService).cleanup();
      await expect(access(mode)).rejects.toMatchObject({ status: 404 });
      await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('reconciles missing originals and keeps unindexed files inaccessible on restart', async () => {
      const id = await uploadWithPreview('', await create(''));
      await app.close();
      const { directory, thumbs } = layout('');
      await rm(join(directory, id));
      const unpublished = randomUUID();
      await writeFile(join(directory, unpublished), 'uncommitted');
      await mkdir(join(thumbs, unpublished), { recursive: true });
      await writeFile(join(thumbs, unpublished, 'thumbnail.webp'), 'preview');
      const orphan = 'unpublished.txt';
      await writeFile(join(directory, orphan), 'private');
      await start();
      expect(await app.get(FileMetadataStore).files('standard', uuid)).toEqual([]);
      await expect(stat(join(thumbs, id))).rejects.toMatchObject({ code: 'ENOENT' });
      await request(server).get('/download/' + uuid).expect(200, { files: [] });
      await request(server).get('/download/' + uuid + '/' + unpublished).expect(404);
      await request(server).get('/download/' + uuid + '/' + orphan).expect(400);
      expect(await readdir(directory)).not.toContain(unpublished);
      expect(await readdir(thumbs)).not.toContain(unpublished);
      expect(transfers.limits.budget.used).toBe(await diskBytes(root));
    });

    it('removes abandoned uploads and expired transfer folders in both roots at startup', async () => {
      for (const mode of ['', secure]) {
        await uploadWithPreview(mode, await create(mode));
        await writeFile(join(layout(mode).staging, 'abandoned'), 'unfinished');
      }
      await app.close();
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_601_000);
      await start();
      for (const mode of ['', secure]) {
        const { staging, directory, thumbs } = layout(mode);
        expect(await readdir(staging)).toEqual([]);
        await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(stat(thumbs)).rejects.toMatchObject({ code: 'ENOENT' });
      }
      expect(transfers.limits.budget.used).toBe(0);
    });
  });
});
