import type { Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { forEachConcurrent, isMissing } from './file-system.js';

interface StorageWalk {
  batchSize: number;
  skip?: (path: string) => boolean;
  visit: (path: string, info: Stats) => void | 'skip' | Promise<void | 'skip'>;
  onError?: (error: unknown) => void;
}

// A single work list bounds filesystem calls across the entire tree, including nested folders.
export async function walkStorage(root: string, options: StorageWalk) {

  const pending = [root];

  async function inspect(path: string) {

    try {

      const info = await lstat(path);

      if (info.isSymbolicLink()) {
        return;
      }

      const result = await options.visit(path, info);

      if (result === 'skip' || !info.isDirectory()) {
        return;
      }

      for (const name of await readdir(path)) {
        const child = join(path, name);

        // Exclude owned subtrees before allocating work or reading their metadata.
        if (!options.skip?.(child)) {
          pending.push(child);
        }
      }

    } catch (error) {

      if (isMissing(error)) {
        return;
      }

      if (!options.onError) {
        throw error;
      }

      options.onError(error);
    }
  }

  while (pending.length) {
    await forEachConcurrent(pending.splice(-options.batchSize), inspect, options.batchSize);
  }
}
