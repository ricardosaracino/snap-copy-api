import type { Logger } from '@nestjs/common';
import type { Stats } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { ACCESS_FILE, MANIFEST_FILE } from '../transfer/transfer-paths.js';
import { isMissing, isRealPath } from './file-system.js';
import { hasActiveAccess } from './transfer-access.js';
import { retentionStartMs } from './upload-retention.js';

export const CLEANUP_BATCH_SIZE = 8;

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

  const pending = [root];

  async function cleanEntry(path: string) {

    try {

      const metadata = await lstat(path);

      // lstat alone misses links in the upload root's parent directories.
      if (metadata.isSymbolicLink() || (path === root && !(await isRealPath(path)))) {
        return;
      }

      if (path !== root && retentionStartMs(metadata) <= cutoff) {
        const parent = dirname(path);

        // Transfer metadata lives until its group is removed, even if it could not be restored.
        if (metadata.isFile() && dirname(parent) === root && !basename(parent).startsWith('.')) {
          const name = basename(path);

          if (name === ACCESS_FILE || name === MANIFEST_FILE) {
            return;
          }
        }

        // A renewed sender may outlive both the directory and access file timestamps.
        const group = metadata.isDirectory() && parent === root && !basename(path).startsWith('.');

        if (!group || !(await hasActiveAccess(join(path, ACCESS_FILE)))) {
          await remove(path, metadata);

          return;
        }
      }

      if (metadata.isDirectory()) {
        for (const name of await readdir(path)) {
          pending.push(join(path, name));
        }
      }

    } catch (error) {

      if (!isMissing(error)) {
        logger.error('Unable to clean upload path', { path, error });
      }
    }
  }

  // Share one limit across the tree instead of multiplying it at each depth.
  while (pending.length) {
    await Promise.all(pending.splice(-CLEANUP_BATCH_SIZE).map(cleanEntry));
  }
}
