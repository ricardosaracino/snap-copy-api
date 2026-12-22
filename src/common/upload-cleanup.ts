import type { Logger } from '@nestjs/common';
import type { Stats } from 'node:fs';
import { rm } from 'node:fs/promises';
import { constants } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { ACCESS_FILE, MANIFEST_FILE } from '../transfer/transfer-paths.js';
import { isRealPath } from './file-system.js';
import { walkStorage } from './storage-tree.js';
import { hasActiveAccess } from './transfer-access.js';
import { retentionStartMs } from './upload-retention.js';

export const CLEANUP_BATCH_SIZE = 8;

// Both paths and error messages can contain transfer identifiers and filenames.
export function cleanupErrorCode(error: unknown): string {

  const code = error instanceof Error && 'code' in error ? error.code : undefined;

  return typeof code === 'string' && Object.hasOwn(constants.errno, code) ? code : 'UNKNOWN';
}

export function removeUpload(path: string, metadata: Stats) {

  return rm(path, { recursive: metadata.isDirectory(), force: true });
}

export async function cleanupUploads(
  root: string,
  retentionMs: number,
  logger: Logger,
  remove: typeof removeUpload,
) {

  const cutoff = Date.now() - retentionMs;

  await walkStorage(root, {
    batchSize: CLEANUP_BATCH_SIZE,
    onError: (error) =>
      logger.error('Unable to clean upload path', { code: cleanupErrorCode(error) }),
    async visit(path, metadata) {

      // lstat alone misses links in the upload root's parent directories.
      if (path === root) {
        return (await isRealPath(path)) ? undefined : 'skip';
      }

      if (retentionStartMs(metadata) > cutoff) {
        return;
      }

      const parent = dirname(path);

      const name = basename(path);

      // Transfer metadata lives until its group is removed, even if it could not be restored.
      if (
        metadata.isFile() &&
        (name === ACCESS_FILE || name === MANIFEST_FILE) &&
        dirname(parent) === root &&
        !basename(parent).startsWith('.')
      ) {
        return;
      }

      // A renewed sender may outlive both the directory and access file timestamps.
      const group = metadata.isDirectory() && parent === root && !name.startsWith('.');

      if (group && (await hasActiveAccess(join(path, ACCESS_FILE)))) {
        return;
      }

      await remove(path, metadata);

      return 'skip';
    },
  });
}
