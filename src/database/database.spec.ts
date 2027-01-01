import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { chmod, link, mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createTestDirectory, removeTestDirectory } from '../../test/temp-directory.js';
import { createGrant, renewal } from '../common/transfer-access.js';
import { issueDelivery } from '../transfer/delivery.js';
import { Connection } from './connection.js';
import { databaseFiles, databasePath } from './database-path.js';

describe('SQLite installation and startup', () => {
  let root: string;
  let path: string;
  let config: ConfigService;
  let reader: DatabaseSync | undefined;
  const workers: Connection[] = [];

  beforeEach(async () => {
    root = await createTestDirectory('sqlite');
    path = join(root, 'database', 'snapcopy.db');
    config = new ConfigService({ DATABASE_PATH: path });
  });

  afterEach(async () => {
    reader?.close();
    reader = undefined;
    await Promise.all(workers.splice(0).map(worker => worker.close()));
    await removeTestDirectory(root);
  });

  function connection() {
    const worker = new Connection();
    workers.push(worker);
    return worker;
  }

  async function install() {
    const worker = connection();
    const result = await worker.open(config, true);
    await worker.close();
    return result;
  }

  it('installs once and reopens the same WAL database with the embedded engine', async () => {
    const result = await install();
    await expect(connection().open(config, true)).rejects.toThrow('empty');
    const worker = connection();
    const ready = worker.open(config);
    await expect(worker.open(config, true)).rejects.toThrow('already used');
    await expect(ready).resolves.toEqual(result);
    reader = new DatabaseSync(path, { readOnly: true });
    expect(result).toEqual({ engine: process.versions['sqlite'], schema: 4 });
    expect(reader.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
    expect(reader.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' });
    expect(reader.prepare('SELECT identity FROM installation').get()).toMatchObject({
      identity: await readFile(path + '.identity', 'utf8'),
    });
    const pending = worker.send({ kind: 'groups', mode: 'standard' });
    await worker.close();
    await expect(pending).resolves.toEqual([]);
    await expect(worker.send({ kind: 'clear', mode: 'standard', uuid: randomUUID() })).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it.each([2, 3, 42])('rejects missing state, mismatched identity and schema %i without resetting storage', async version => {
    await expect(connection().open(config)).rejects.toThrow('missing');
    await install();
    const identity = await readFile(path + '.identity');
    await writeFile(path + '.identity', randomUUID());
    await expect(connection().open(config)).rejects.toThrow('identity mismatch');
    await writeFile(path + '.identity', identity);
    reader = new DatabaseSync(path);
    reader.exec('PRAGMA user_version = ' + version);
    reader.close();
    reader = undefined;
    await expect(connection().open(config)).rejects.toThrow('schema version');
    reader = new DatabaseSync(path, { readOnly: true });
    expect(reader.prepare('PRAGMA user_version').get()).toEqual({ user_version: version });
    reader.close();
    reader = undefined;
    await unlink(path);
    await expect(connection().open(config)).rejects.toThrow('missing');
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 15_000);

  it('resolves the local database under the project and keeps production storage external', () => {
    const local = './database/snapcopy.db';
    const production = { NODE_ENV: 'production' };
    expect(databasePath(new ConfigService({ DATABASE_PATH: local }))).toBe(resolve(local));
    for (const value of [local, resolve(local)]) {
      const settings = new ConfigService({ ...production, DATABASE_PATH: value });
      expect(() => databasePath(settings)).toThrow('separate');
    }
    expect(databasePath(new ConfigService({ ...production, DATABASE_PATH: path }))).toBe(path);
    for (const key of ['UPLOAD_DIR', 'SECURE_UPLOAD_DIR', 'WEB_ROOT']) {
      const settings = new ConfigService({ DATABASE_PATH: local, [key]: './database' });
      expect(() => databasePath(settings)).toThrow('separate');
    }
  });

  it('rejects unsafe paths, shared directories, junctions and linked files', async () => {
    for (const value of ['', ':memory:', 'file.db', 'src/database/file.db', 'database/../database/file.db']) {
      expect(() => databasePath(new ConfigService({ DATABASE_PATH: value }))).toThrow('separate');
    }
    for (const key of ['UPLOAD_DIR', 'SECURE_UPLOAD_DIR', 'WEB_ROOT']) {
      for (const value of [root, join(dirname(path), 'child')]) {
        const settings = new ConfigService({ DATABASE_PATH: path, [key]: value });
        await expect(databaseFiles(settings, true)).rejects.toThrow('separate');
      }
    }
    const other = join(root, 'other');
    await mkdir(other);
    await symlink(other, dirname(path), 'junction');
    await expect(databaseFiles(config, true)).rejects.toThrow();
    await unlink(dirname(path));
    await install();
    await link(path, join(other, 'unsafe'));
    await expect(databaseFiles(config)).rejects.toThrow('unsafe');
    await unlink(join(other, 'unsafe'));
    await writeFile(path + '-wal', '');
    await link(path + '-wal', join(other, 'unsafe'));
    await expect(databaseFiles(config)).rejects.toThrow('unsafe');
  });

  it('fails closed with a read-only database', async () => {
    await install();
    await chmod(path, 0o400);
    try {
      await expect(connection().open(config)).rejects.toThrow();
    } finally {
      await chmod(path, 0o600);
    }
  });

  it('cannot renew expired access while waiting for a SQLite writer', async () => {
    const worker = connection();
    await worker.open(config, true);
    const uuid = randomUUID();
    const mode = 'standard';
    const createdAt = Date.now();
    const record = {
      digest: createGrant().digest, createdAt, expiresAt: createdAt + 1000, manifestJson: null, receiveId: undefined,
    };
    const { access } = issueDelivery();
    await worker.send({ kind: 'create', mode, uuid, record: { ...record, delivery: access } });
    reader = new DatabaseSync(path);
    reader.exec('BEGIN IMMEDIATE');
    const change = renewal({ ...record, uuid }, 60_000, record.expiresAt - 20);
    const pending = worker.send({ kind: 'commit', mode, change });
    await new Promise(resolve => setTimeout(resolve, 50));
    reader.exec('ROLLBACK');
    await expect(pending).resolves.toBe('expired');
    await expect(worker.send({ kind: 'transfer', mode, uuid })).resolves.toMatchObject({ ...record, receiveId: null });
  });

  it('bounds the queue and waits for another writer off the event loop', async () => {
    const worker = connection();
    await worker.open(config, true);
    reader = new DatabaseSync(path);
    reader.exec('BEGIN IMMEDIATE');
    const pending = Array.from({ length: 64 }, () => worker.send({ kind: 'clear', mode: 'standard', uuid: randomUUID() }));
    await expect(worker.send({ kind: 'clear', mode: 'standard', uuid: randomUUID() })).rejects.toThrow('queue full');
    await new Promise(resolve => setTimeout(resolve, 50));
    reader.exec('ROLLBACK');
    await Promise.all(pending);
  });
});
