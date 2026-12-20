import { join } from 'node:path';
import { encodeStorageName, requireGroupId } from '../common/storage-name.js';

export const ACCESS_FILE = 'access.json';

export const MANIFEST_FILE = 'manifest.json';

export function paths(root: string, uuid: string) {

  const group = encodeStorageName(requireGroupId(uuid));

  const directory = join(root, group);

  return {
    directory,
    record: join(directory, ACCESS_FILE),
    thumbs: join(root, '.thumbs', group),
    staging: join(root, '.incoming'),
    manifest: join(directory, MANIFEST_FILE),
  };
}

export type TransferPaths = ReturnType<typeof paths>;
