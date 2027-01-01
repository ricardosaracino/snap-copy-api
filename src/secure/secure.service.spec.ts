import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { link, lstat, mkdir, readdir, readFile, rename, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { expireFile, testStore, withDatabase } from '../../test/database.js';
import { manifestBytes, manifestFixture } from '../../test/manifest.js';
import { createTestDirectory, removeTestDirectory } from '../../test/temp-directory.js';
import { paths } from '../transfer/transfer-paths.js';
import type { TransferStorage } from '../transfer/transfer-storage.js';
import { TransferService } from '../transfer/transfer.service.js';
import { SecureService } from './secure.service.js';

const metadataStore = testStore();

const hour = 3_600_000;

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, lstat: vi.fn(fs.lstat), rename: vi.fn(fs.rename), rm: vi.fn(fs.rm), unlink: vi.fn(fs.unlink) };
});

describe('Secure Transfer storage', () => {
  let base: string;
  let standard: string;
  let root: string;
  let storage: TransferStorage;
  let manager: TransferService['secure'];
  let service: SecureService;
  let uuid: string;
  let name: string;
  let authorization: string;

  function configure(options: Record<string, string> = {}) {
    return new TransferService(new ConfigService({
      UPLOAD_DIR: standard, SECURE_UPLOAD_DIR: root, UPLOAD_RETENTION_MINUTES: 1,
      ...options,
    }), metadataStore());
  }

  async function restart(options?: Record<string, string>) {
    const transfers = configure(options);
    await transfers.onModuleInit();
    manager = transfers.secure;
    storage = manager.storage;
    service = new SecureService(transfers);
  }

  function upload(source: Readable) {
    return manager.upload(uuid, authorization, store => store(name, 'original', source));
  }

  async function startUpload() {
    const source = new PassThrough();
    const writing = upload(source);
    source.write(Buffer.alloc(42));
    await once(source, 'resume');
    return { source, writing };
  }

  function saveWithPreview() {
    return manager.upload(uuid, authorization, async store => {
      await store(name, 'original', Readable.from([Buffer.alloc(59)]));
      await store(name, 'preview', Readable.from([Buffer.alloc(41)]));
    });
  }

  beforeEach(async () => {
    base = await createTestDirectory('secure-unit');
    root = join(base, 'secure');
    standard = join(base, 'standard');
    uuid = randomUUID();
    name = randomBytes(55).toString('base64url');
    await restart();
    const result = await manager.create(uuid);
    authorization = 'Bearer ' + result.writeToken;
    await service.publishManifest(uuid, authorization, manifestFixture);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await removeTestDirectory(base);
  });

  it.each(['ENOENT', 'ENOTDIR'])('returns 404 on %s when moving a staged upload', async code => {
    const transfer = storage.transfers.get(uuid)!;
    const deadline = transfer.expiresAt;
    const used = storage.budget.used;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error('missing stage'), { code }));
    await expect(upload(Readable.from([randomBytes(41)]))).rejects.toMatchObject({ status: 404 });
    expect(transfer.expiresAt).toBe(deadline);
    expect(await readdir(transfer.staging)).toEqual([]);
    expect(storage.budget.used).toBe(used);
    expect((await manager.reader.listing(uuid)).files).toEqual([]);
  });

  it('preserves unexpected errors when moving a staged upload', async () => {
    const error = Object.assign(new Error('disk failure'), { code: 'EIO' });
    vi.mocked(rename).mockRejectedValueOnce(error);
    await expect(upload(Readable.from([randomBytes(41)]))).rejects.toBe(error);
  });

  it('leaves sender access unchanged when a file deletion fails on disk', async () => {
    const saved = await upload(Readable.from([Buffer.alloc(41)]));
    const transfer = storage.transfers.get(uuid)!;
    const previous = await metadataStore().transfer('secure', uuid);
    const deadline = transfer.expiresAt;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    const error = Object.assign(new Error('busy'), { code: 'EBUSY' });
    vi.mocked(unlink).mockRejectedValueOnce(error);
    await expect(manager.delete(uuid, authorization, saved.uuid)).rejects.toBe(error);
    expect(transfer.expiresAt).toBe(deadline);
    expect(await metadataStore().transfer('secure', uuid)).toEqual(previous);
    await manager.delete(uuid, authorization, saved.uuid);
    expect(transfer.expiresAt).toBe(Date.now() + hour);
  });

  it('checks only the supported preview for each listed Secure file', async () => {
    await saveWithPreview();
    vi.mocked(lstat).mockClear();
    const [entry] = (await manager.reader.listing(uuid)).files;
    expect(entry.thumbnailUrl).toBe('/secure/thumbnail/' + uuid + '/' + entry.uuid);
    expect(entry.thumbnailLargeUrl).toBeNull();
    expect(lstat).not.toHaveBeenCalledWith(expect.stringContaining('thumbnail-large.webp'));
  });

  it('keeps uploads independent of damaged manifests without serving or replacing them', async () => {
    for (const content of ['{', JSON.stringify({ ...manifestFixture, filename: 'private' })]) {
      withDatabase(db => db.prepare('UPDATE transfers SET manifest_json = ? WHERE uuid = ?').run(content, uuid));
      await expect(service.manifest(uuid)).rejects.toMatchObject({ status: 404 });
      await expect(upload(Readable.from([Buffer.alloc(41)]))).resolves.toMatchObject({ filename: name });
      await expect(service.publishManifest(uuid, authorization, manifestFixture)).rejects.toMatchObject({ status: 404 });
    }
  });

  it('charges a late manifest against the remaining transfer capacity exactly once', async () => {
    const id = randomUUID();
    const { writeToken } = await manager.create(id);
    const auth = 'Bearer ' + writeToken;
    const transfer = storage.transfers.get(id)!;
    transfer.bytes = 1024 ** 3 - manifestBytes + 1;
    const used = storage.budget.used;
    await expect(service.publishManifest(id, auth, manifestFixture)).rejects.toMatchObject({ status: 413 });
    await expect(service.manifest(id)).rejects.toMatchObject({ status: 404 });
    expect(storage.budget.used).toBe(used);
    transfer.bytes--;
    expect(await service.publishManifest(id, auth, manifestFixture)).toBe(true);
    expect(await service.publishManifest(id, auth, manifestFixture)).toBe(false);
    expect(transfer.bytes).toBe(1024 ** 3);
    expect(storage.budget.used).toBe(used + manifestBytes);
  });

  it('releases the manifest reservation when transfer creation fails', async () => {
    const used = storage.budget.used;
    const error = Object.assign(new Error('busy'), { code: 'EBUSY' });
    vi.spyOn(metadataStore(), 'create').mockRejectedValueOnce(error);
    const id = randomUUID();
    await expect(manager.create(id)).rejects.toBe(error);
    await expect(lstat(join(root, id))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(storage.budget.reserved).toBe(0);
    expect(storage.budget.used).toBe(used);
  });

  it('restores the manifest reservation after a failed publication and charges a retry once', async () => {
    const id = randomUUID();
    const { writeToken } = await manager.create(id);
    const auth = 'Bearer ' + writeToken;
    const used = storage.budget.used;
    expect(storage.budget.reserved).toBe(manifestBytes);
    const error = Object.assign(new Error('busy'), { code: 'EBUSY' });
    vi.spyOn(metadataStore(), 'commit').mockRejectedValueOnce(error);
    await expect(service.publishManifest(id, auth, manifestFixture)).rejects.toBe(error);
    expect(storage.budget.used).toBe(used);
    expect(storage.budget.reserved).toBe(manifestBytes);
    expect((await metadataStore().transfer('secure', id)).manifestJson).toBeNull();
    expect(await service.publishManifest(id, auth, manifestFixture)).toBe(true);
    expect(await service.publishManifest(id, auth, manifestFixture)).toBe(false);
    expect(storage.budget.reserved).toBe(0);
    expect(storage.budget.used).toBe(used + manifestBytes);
  });

  it.each(['UPLOAD_DIR', 'SECURE_UPLOAD_DIR'])('keeps %s separate from the web root', key => {
    const web = join(base, 'site');
    for (const [directory, webRoot] of [[web, web], [join(web, 'storage'), web], [web, join(web, 'nested')]]) {
      expect(() => configure({ [key]: directory, WEB_ROOT: webRoot })).toThrow('WEB_ROOT');
    }
    expect(() => configure({ [key]: join(base, 'site-private'), WEB_ROOT: web })).not.toThrow();
  });

  it('rejects overlapping or linked roots, linked parents and unsafe quota settings', async () => {
    for (const value of ['', '.', base, standard, join(standard, '.private')]) {
      expect(() => configure({ SECURE_UPLOAD_DIR: value })).toThrow('SECURE_UPLOAD_DIR');
    }
    expect(() => configure({ WEB_ROOT: base })).toThrow('WEB_ROOT');
    expect(() => configure({ UPLOAD_DIR: join(root, 'public') })).toThrow('UPLOAD_DIR');
    for (const value of ['', '0', '-1', 'not a number', '4.1']) {
      expect(() => configure({ MAX_STORAGE_BYTES: value })).toThrow('MAX_STORAGE_BYTES');
    }
    const alias = join(base, 'alias');
    await symlink(root, alias, 'junction');
    await expect(configure({ UPLOAD_DIR: alias }).onModuleInit()).rejects.toThrow('links');
    await expect(configure({ SECURE_UPLOAD_DIR: join(alias, 'nested') }).onModuleInit())
      .rejects.toThrow('links');
  });

  it('authenticates streams even when the manifest has not arrived', async () => {
    const receive = vi.fn();
    await expect(manager.upload(uuid, undefined, receive)).rejects.toMatchObject({ status: 401 });
    await expect(manager.upload(uuid, 'Bearer ' + 'x'.repeat(43), receive)).rejects.toMatchObject({ status: 401 });
    const next = randomUUID();
    const sender = await manager.create(next);
    await expect(manager.upload(next, authorization, receive)).rejects.toMatchObject({ status: 401 });
    expect(receive).not.toHaveBeenCalled();
    await expect(manager.upload(next, 'Bearer ' + sender.writeToken, receive)).rejects.toMatchObject({ status: 400 });
    expect(receive).toHaveBeenCalledOnce();
  });

  it('checks quota for each chunk and releases failed writes', async () => {
    await restart({ MAX_STORAGE_BYTES: String(manifestBytes + 50) });
    await expect(upload(Readable.from([Buffer.alloc(41), Buffer.alloc(10)]))).rejects.toMatchObject({ status: 413 });
    expect(storage.budget.used).toBe(manifestBytes);
    expect(await readdir(paths(root, uuid).staging)).toEqual([]);
    const saved = await upload(Readable.from([Buffer.alloc(50)]));
    expect(storage.budget.used).toBe(manifestBytes + 50);
    await manager.delete(uuid, authorization, saved.uuid);
    expect(storage.budget.used).toBe(manifestBytes);
  });

  it.each([true, false])('discards interrupted uploads with a stream error of %s', async (error) => {
    const source = new PassThrough();
    const writing = upload(source);
    source.write('partial');
    await once(source, 'resume');
    expect((await manager.reader.listing(uuid)).files).toEqual([]);
    source.destroy(error ? new Error('connection lost') : undefined);
    await expect(writing).rejects.toMatchObject({ status: 400 });
    expect(storage.budget.used).toBe(manifestBytes);
    expect(await readdir(paths(root, uuid).staging)).toEqual([]);
    expect(source.listenerCount('close')).toBe(0);
  });

  it('cancels writers and rejects a previous credential after recreating the group', async () => {
    const stream = new PassThrough();
    const writing = expect(upload(stream)).rejects.toMatchObject({ status: 404 });
    stream.write('partial');
    await once(stream, 'resume');
    await manager.delete(uuid, authorization);
    await writing;
    expect(storage.budget.used).toBe(0);
    expect(await readdir(paths(root, uuid).staging)).toEqual([]);
    await manager.create(uuid);
    await expect(manager.delete(uuid, authorization)).rejects.toMatchObject({ status: 401 });
  });

  it('retries failed staging deletions without removing a concurrent upload', async () => {
    const error = Object.assign(new Error('busy'), { code: 'EBUSY' });
    vi.mocked(unlink).mockRejectedValueOnce(error);
    await expect(upload(Readable.from(['short']))).rejects.toBe(error);
    expect(storage.budget.used).toBe(manifestBytes + 5);
    const { source, writing } = await startUpload();
    vi.mocked(unlink).mockRejectedValueOnce(error);
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await manager.cleanup();
    expect(log).toHaveBeenCalledWith('Unable to remove discarded upload');
    await manager.cleanup();
    source.end();
    await writing;
    expect(await readdir(paths(root, uuid).staging)).toEqual([]);
    expect(storage.budget.used).toBe(manifestBytes + 42);
  });

  it('protects an active stream when staging files and their folder reach the age limit', async () => {
    const { source, writing } = await startUpload();
    const { staging } = paths(root, uuid);
    await vi.waitFor(async () => expect(await readdir(staging)).toHaveLength(1));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await manager.cleanup();
    const fresh = new Date(Date.now());
    await utimes(staging, fresh, fresh);
    await manager.cleanup();
    source.end();
    await writing;
    expect(await readdir(staging)).toEqual([]);
    expect(storage.budget.used).toBe(manifestBytes + 42);
    clock.mockRestore();
  });

  it('charges abandoned files that could not be removed on startup until cleanup succeeds', async () => {
    const { staging } = paths(root, uuid);
    await mkdir(staging);
    const abandoned = join(staging, 'abandoned');
    await writeFile(abandoned, 'abandoned');
    await mkdir(join(staging, 'old-upload'));
    await writeFile(join(staging, 'old-upload', 'chunk'), 'partial');
    vi.mocked(unlink).mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    const errorLog = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await restart();
    expect(errorLog).toHaveBeenCalledOnce();
    expect(await readdir(staging)).toEqual(['abandoned']);
    expect(storage.budget.used).toBe(manifestBytes + 9);
    await manager.cleanup();
    expect(await readdir(staging)).toEqual([]);
    expect(storage.budget.used).toBe(manifestBytes);
  });

  it('keeps revoked data charged and blocks UUID reuse across a failed startup cleanup', async () => {
    await saveWithPreview();
    const error = Object.assign(new Error('busy'), { code: 'EBUSY' });
    vi.mocked(rm).mockRejectedValueOnce(error);
    await expect(manager.delete(uuid, authorization)).rejects.toBe(error);
    vi.mocked(rm).mockRejectedValueOnce(error);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await restart();
    expect(storage.budget.used).toBe(41);
    expect(await metadataStore().files('secure', uuid)).toHaveLength(1);
    await expect(manager.create(uuid)).rejects.toMatchObject({ status: 409 });
    await manager.cleanup();
    expect(await metadataStore().files('secure', uuid)).toEqual([]);
    expect(storage.budget.used).toBe(0);
    await manager.create(uuid);
    expect(storage.budget.used).toBe(0);
  });

  it('retries revoked directory cleanup, including charges for its thumbnail', async () => {
    await saveWithPreview();
    const error = Object.assign(new Error('busy'), { code: 'EBUSY' });
    vi.mocked(rm).mockRejectedValueOnce(error);
    await expect(manager.delete(uuid, authorization)).rejects.toBe(error);
    expect(storage.budget.used).toBe(manifestBytes + 100);
    await expect(manager.reader.listing(uuid)).rejects.toMatchObject({ status: 404 });
    await expect(service.manifest(uuid)).rejects.toMatchObject({ status: 404 });
    await manager.cleanup();
    await manager.cleanup();
    expect(storage.transfers.size).toBe(0);
    expect(storage.budget.used).toBe(0);
  });

  it('finishes removal of previews after a restart during whole-transfer deletion', async () => {
    const saved = await saveWithPreview();
    const { thumbs } = paths(root, uuid);
    const error = Object.assign(new Error('busy'), { code: 'EBUSY' });
    vi.mocked(rm).mockRejectedValueOnce(error);
    await expect(manager.delete(uuid, authorization)).rejects.toBe(error);
    expect(await readdir(thumbs)).toEqual([saved.uuid]);
    await restart();
    await expect(readdir(thumbs)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await readdir(root)).some(entry => entry.startsWith('.removed-'))).toBe(false);
    expect(storage.budget.used).toBe(0);
    expect(storage.transfers.size).toBe(0);
  });

  it('expires individual files inside a renewed group and keeps the newer file usable', async () => {
    const { uuid: old } = await saveWithPreview();
    const transfer = storage.transfers.get(uuid)!;
    name = randomBytes(55).toString('base64url');
    const saved = await upload(Readable.from([Buffer.alloc(53)]));
    const now = Math.floor(Date.now() / 1000) * 1000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const file = await metadataStore().available('secure', uuid, old);
    expireFile(file.id, now);
    const cutoff = now - 60_000;
    const expired = new Date(cutoff);
    await utimes(transfer.directory, expired, expired);
    const folder = join(transfer.thumbs, file.uuid);
    await utimes(folder, expired, expired);
    const original = join(transfer.directory, file.uuid);
    await utimes(original, expired, expired);

    await manager.cleanup();
    await manager.cleanup();

    expect(await readdir(transfer.directory)).toEqual([saved.uuid]);
    expect(await service.manifest(uuid)).toEqual(manifestFixture);
    expect((await manager.reader.listing(uuid)).files).toEqual([saved]);
    await expect(manager.reader.download(uuid, old)).rejects.toMatchObject({ status: 404 });
    await expect(readdir(folder)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(storage.transfers.get(uuid)?.count).toBe(1);
    expect(transfer.bytes).toBe(manifestBytes + 53);
    expect(storage.budget.used).toBe(transfer.bytes);
    await manager.delete(uuid, authorization, saved.uuid);
    expect(storage.budget.used).toBe(manifestBytes);
  });

  it('removes expired access and manifest on restart regardless of directory timestamps', async () => {
    const transfer = storage.transfers.get(uuid)!;
    const fresh = new Date(transfer.expiresAt);
    await utimes(transfer.directory, fresh, fresh);
    vi.spyOn(Date, 'now').mockReturnValue(transfer.expiresAt);
    await restart();
    await expect(service.manifest(uuid)).rejects.toMatchObject({ status: 404 });
    await expect(metadataStore().transfer('secure', uuid)).rejects.toMatchObject({ status: 404 });
    await manager.cleanup();
    await expect(readdir(transfer.directory)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(storage.transfers.size).toBe(0);
    expect(storage.budget.used).toBe(0);
    await manager.create(uuid);
  });

  it('sweeps old staging and unknown folders without expiring live previews', async () => {
    const saved = await saveWithPreview();
    const transfer = storage.transfers.get(uuid)!;
    const abandoned = join(root, 'unregistered', 'old');
    await mkdir(abandoned, { recursive: true });
    await writeFile(join(abandoned, 'fresh'), 'data');
    await writeFile(join(transfer.staging, 'fresh'), 'data');
    await restart();
    const expired = new Date(Date.now() - 61_000);
    for (const path of [root, abandoned, transfer.staging, dirname(transfer.thumbs)]) {
      await utimes(path, expired, expired);
    }

    await manager.cleanup();
    expect((await readdir(root)).sort()).toEqual([basename(transfer.directory), 'unregistered', '.thumbs'].sort());
    expect(await readdir(dirname(abandoned))).toEqual([]);
    expect(saved.thumbnailUrl).toEqual(expect.any(String));
    expect((await manager.reader.listing(uuid)).files).toEqual([saved]);
    expect(transfer.count).toBe(1);
    expect(storage.budget.used).toBe(manifestBytes + 100);
    await saveWithPreview();
    expect(storage.budget.used).toBe(manifestBytes + 100);
  });

  it('keeps failed preview removals charged and retries them on the next sweep', async () => {
    const saved = await saveWithPreview();
    const transfer = storage.transfers.get(uuid)!;
    const expired = new Date(Date.now() - 61_000);
    await utimes(transfer.thumbs, expired, expired);
    const file = await metadataStore().available('secure', uuid, saved.uuid);
    expireFile(file.id, Date.now());
    const error = Object.assign(new Error('busy'), { code: 'EBUSY' });
    vi.mocked(rm).mockRejectedValueOnce(error);
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await manager.cleanup();
    expect(log).toHaveBeenCalledOnce();
    expect(storage.budget.used).toBe(manifestBytes + 100);
    expect(await readdir(transfer.thumbs)).toEqual([file.uuid]);
    await manager.cleanup();
    expect(storage.budget.used).toBe(manifestBytes);
    expect(transfer.count).toBe(0);
    expect(await readdir(transfer.thumbs)).toEqual([]);
    expect(await metadataStore().find('secure', uuid, saved.uuid)).toBeUndefined();
  });

  it('restores a renewed deadline and removes an old group once access expires', async () => {
    await saveWithPreview();
    const layout = paths(root, uuid);
    const expiresAt = storage.transfers.get(uuid)!.expiresAt;
    await writeFile(join(layout.staging, randomUUID()), 'abandoned');
    await restart();
    expect(storage.budget.used).toBe(manifestBytes + 100);
    expect(await readdir(layout.staging)).toEqual([]);
    expect(storage.transfers.get(uuid)!.expiresAt).toBe(expiresAt);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt - 10_000);
    const saved = await upload(Readable.from([Buffer.alloc(51)]));
    expect(storage.budget.used).toBe(manifestBytes + 51);
    await expect(manager.reader.thumbnail(uuid, saved.uuid)).rejects.toMatchObject({ status: 404 });
    const renewed = Date.now() + hour;
    expect(storage.transfers.get(uuid)!.expiresAt).toBe(renewed);
    clock.mockReturnValue(expiresAt);
    await restart();
    await manager.cleanup();
    expect(storage.transfers.get(uuid)!.expiresAt).toBe(renewed);
    expect(await service.manifest(uuid)).toEqual(manifestFixture);
    clock.mockReturnValue(renewed);
    await restart();
    expect(storage.transfers.size).toBe(0);
    expect(storage.budget.used).toBe(0);
    await expect(readdir(layout.directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('restores concurrent groups and sweeps only the expired groups', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const ids = Array.from({ length: 9 }, () => randomUUID());
    await Promise.all(ids.map(async id => {
      const { writeToken } = await manager.create(id);
      await service.publishManifest(id, 'Bearer ' + writeToken, manifestFixture);
    }));
    clock.mockReturnValue(Date.now() + hour - 30_000);
    const fresh = randomUUID();
    await manager.create(fresh);
    await restart();
    expect(storage.transfers.size).toBe(11);
    expect(storage.budget.used).toBe(10 * manifestBytes);
    clock.mockReturnValue(Date.now() + 30_000);
    await manager.cleanup();
    expect([...storage.transfers.keys()]).toEqual([fresh]);
    expect(storage.budget.used).toBe(0);
  });

  it('rejects publication after expiry and leaves the stored encryption details unchanged', async () => {
    const { source, writing } = await startUpload();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + hour + 1);
    source.end();
    await expect(writing).rejects.toMatchObject({ status: 404 });
    expect((await metadataStore().transfer('secure', uuid)).manifestJson).toBe(JSON.stringify(manifestFixture));
    expect(await readdir(paths(root, uuid).staging)).toEqual([]);
  });

  it('prevents a pending retry from restoring a deleted file', async () => {
    const saved = await upload(Readable.from([Buffer.alloc(41)]));
    const retry = new PassThrough();
    const writing = expect(upload(retry)).rejects.toMatchObject({ status: 404 });
    retry.write('partial');
    await once(retry, 'resume');
    await manager.delete(uuid, authorization, saved.uuid);
    await writing;
    expect((await manager.reader.listing(uuid)).files).toEqual([]);
    expect(storage.budget.used).toBe(manifestBytes);
  });

  it('enforces file counts and transfer byte limits without leaking space', async () => {
    const transfer = storage.transfers.get(uuid)!;
    transfer.count = 1_000;
    await expect(upload(Readable.from([Buffer.alloc(41)]))).rejects.toMatchObject({ status: 413 });
    transfer.count = 1;
    transfer.bytes = 1024 ** 3;
    await expect(upload(Readable.from([Buffer.alloc(41)]))).rejects.toMatchObject({ status: 413 });
    expect(storage.budget.used).toBe(manifestBytes);
    expect(await readdir(transfer.staging)).toEqual([]);
  });

  it('refuses linked thumbnails and leaves outside files untouched', async () => {
    const layout = paths(root, uuid);
    const outside = join(base, 'outside');
    await mkdir(outside);
    await mkdir(dirname(layout.thumbs));
    await symlink(outside, layout.thumbs, 'junction');
    await mkdir(join(outside, name));
    const privatePath = join(outside, name, 'thumbnail.webp');
    await writeFile(privatePath, 'unrelated');
    await expect(saveWithPreview()).rejects.toMatchObject({ status: 404 });
    expect(await readFile(privatePath, 'utf8')).toBe('unrelated');
  });

  it.each(['private data', '{"private":"data"}'])('keeps invalid stored metadata out of errors (%s)', async data => {
    withDatabase(db => db.prepare('UPDATE transfers SET manifest_json = ? WHERE uuid = ?').run(data, uuid));
    await expect(service.manifest(uuid)).rejects.toMatchObject({ status: 404, message: 'Not Found' });
    await expect(service.publishManifest(uuid, authorization, manifestFixture)).rejects.toMatchObject({ status: 404 });
    expect((await metadataStore().transfer('secure', uuid)).manifestJson).toBe(data);
    withDatabase(db => {
      db.exec('PRAGMA ignore_check_constraints = ON');
      db.prepare('UPDATE transfers SET token_digest = ? WHERE uuid = ?').run(data, uuid);
    });
    await expect(manager.reader.listing(uuid)).rejects.toMatchObject({ status: 404, message: 'Not Found' });
  });

  it('rejects hard links, corrupt credentials and a substituted storage parent', async () => {
    const layout = paths(root, uuid);
    const outside = join(base, 'outside');
    await mkdir(outside);
    const { uuid: id } = await upload(Readable.from([Buffer.alloc(50)]));
    await rm(join(layout.directory, id));
    const source = join(base, 'hard-link-source');
    await writeFile(source, Buffer.alloc(50));
    await link(source, join(layout.directory, id));
    await expect(manager.reader.download(uuid, id)).rejects.toMatchObject({ status: 404 });
    await rm(join(layout.directory, id));
    withDatabase(db => db.prepare('UPDATE transfers SET token_digest = ? WHERE uuid = ?').run('a'.repeat(64), uuid));
    await expect(upload(Readable.from([Buffer.alloc(42)]))).rejects.toMatchObject({ status: 404 });
    await rename(root, join(base, 'original'));
    await mkdir(join(outside, basename(layout.directory)));
    await symlink(outside, root, 'junction');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + hour + 1);
    const logger = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await manager.cleanup();
    expect(logger).not.toHaveBeenCalled();
    expect(await readdir(outside)).toEqual([basename(layout.directory)]);
  });
});
