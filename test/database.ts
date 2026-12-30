import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { join } from 'node:path';
import { DatabaseSync, type DatabaseSyncOptions } from 'node:sqlite';
import { Connection } from '../src/database/connection.js';
import { SqliteFileMetadataStore } from '../src/database/database.service.js';
import { FileMetadataStore } from '../src/transfer/file-metadata.store.js';
import type { TransferMode } from '../src/transfer/transfer-routes.js';
import { createTestDirectory, removeTestDirectory } from './temp-directory.js';

let databaseRoot: string;
let store: SqliteFileMetadataStore | undefined;
export let databasePath: string;

// Keep each suite's SQLite state outside the upload trees measured by storage tests.
beforeAll(async () => {
  databaseRoot = await createTestDirectory('db');
  databasePath = join(databaseRoot, 'database', 'snapcopy.db');
  const connection = new Connection();
  try {
    await connection.open(new ConfigService({ DATABASE_PATH: databasePath }), true);
  } finally {
    await connection.close();
  }
});

// Isolate cases while preserving database state across restarts within one test.
beforeEach(() => {
  withDatabase(db => db.exec('DELETE FROM transfers'));
});

afterAll(async () => {
  await store?.onApplicationShutdown();
  if (databaseRoot) {
    await removeTestDirectory(databaseRoot);
  }
});

export function testStore() {
  beforeAll(async () => {
    const config = new ConfigService({ DATABASE_PATH: databasePath });
    store = new SqliteFileMetadataStore(config);
    await store.initialize();
  });
  return () => store!;
}

export function withDatabase<T>(
  action: (db: DatabaseSync) => T,
  options: Pick<DatabaseSyncOptions, 'readOnly'> = {},
) {
  const db = new DatabaseSync(databasePath, options);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    return action(db);
  } finally {
    db.close();
  }
}

export function expireFile(id: number, now: number) {
  withDatabase(db => db.prepare('UPDATE files SET created_at = ?, expires_at = ? WHERE id = ?')
    .run(now - 1000, now, id));
}

export function seedFile(mode: TransferMode, transferUuid: string, fileUuid: string, filename: string,
  size: number, createdAt: number, expiresAt: number, thumbnailBytes = 0, thumbnailLargeBytes = 0) {
  return withDatabase(db => Number(db.prepare(`
    INSERT INTO files (transfer_id, uuid, filename, size_bytes, thumbnail_bytes,
      thumbnail_large_bytes, created_at, expires_at)
    VALUES ((SELECT id FROM transfers WHERE mode = ? AND uuid = ?), ?, ?, ?, ?, ?, ?, ?)
  `).run(mode, transferUuid, fileUuid, filename, size, thumbnailBytes,
    thumbnailLargeBytes, createdAt, expiresAt).lastInsertRowid));
}

export function storedAccess(app: INestApplication, uuid: string, mode: TransferMode = 'standard') {
  return app.get(FileMetadataStore).transfer(mode, uuid);
}
