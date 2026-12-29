import type { Logger } from '@nestjs/common';
import type { Stats } from 'node:fs';
import { lstat, rm } from 'node:fs/promises';
import { constants } from 'node:os';
import { dirname } from 'node:path';
import { fileSystemCode, isRealPath } from './file-system.js';
import { walkStorage } from './storage-tree.js';

export const CLEANUP_BATCH_SIZE = 8;

// Both paths and error messages can contain transfer identifiers and filenames.
export function cleanupErrorCode(error: unknown): string {

  const code = fileSystemCode(error);

  return code && Object.hasOwn(constants.errno, code) ? code : 'UNKNOWN';
}

// Recheck the entry after acquiring its lock. A concurrent upload may have replaced it.
export async function removeUpload(path: string, metadata: Stats) {

  const current = await lstat(path);

  if (
    !current.isSymbolicLink() &&
    current.dev === metadata.dev &&
    current.ino === metadata.ino &&
    current.mtimeMs === metadata.mtimeMs &&
    current.ctimeMs === metadata.ctimeMs &&
    (await isRealPath(dirname(path)))
  ) {
    await rm(path, { recursive: current.isDirectory(), force: true });
  }
}

export async function cleanupUploads(
  root: string,
  retentionMs: number,
  logger: Logger,
  remove: typeof removeUpload,
  owned: (path: string) => boolean,
) {

  const cutoff = Date.now() - retentionMs;

  await walkStorage(root, {
    batchSize: CLEANUP_BATCH_SIZE,
    skip: owned,
    onError: (error) =>
      logger.error('Unable to clean upload path', { code: cleanupErrorCode(error) }),
    async visit(path, metadata) {

      // lstat alone misses links in the upload root's parent directories.
      if (path === root) {
        return (await isRealPath(path)) ? undefined : 'skip';
      }

      // Only unowned entries use filesystem age. Indexed files have fixed SQLite deadlines.
      if (Math.ceil(metadata.mtimeMs) > cutoff) {
        return;
      }

      await remove(path, metadata);

      return 'skip';
    },
  });
}
