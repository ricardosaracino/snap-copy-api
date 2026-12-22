import type { ConfigService } from '@nestjs/config';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { encodeStorageName, requireGroupId } from '../common/storage-name.js';

export const ACCESS_FILE = 'access.json';

export const MANIFEST_FILE = 'manifest.json';

function containsPath(parent: string, child: string) {

  const path = relative(parent, child);

  return !isAbsolute(path) && path.split(sep)[0] !== '..';
}

function overlaps(first: string, second: string) {

  return containsPath(first, second) || containsPath(second, first);
}

export function storageRoots(config: ConfigService) {

  const web = resolve(config.get<string>('WEB_ROOT', './public'));

  function storageRoot(key: string, fallback: string) {

    const value = config.get<string>(key, fallback);

    const root = resolve(value);

    // Expiry recursively deletes entries. Never sweep the app or a whole volume.
    if (!value.trim() || root === parse(root).root || containsPath(root, process.cwd())) {
      throw new Error(`${key} must be a dedicated storage directory`);
    }

    if (overlaps(root, web)) {
      throw new Error(`${key} must be separate from WEB_ROOT`);
    }

    return root;
  }

  const standard = storageRoot('UPLOAD_DIR', './uploads');

  const secure = storageRoot('SECURE_UPLOAD_DIR', './secure-uploads');

  if (overlaps(standard, secure)) {
    throw new Error('SECURE_UPLOAD_DIR must be separate from UPLOAD_DIR');
  }

  return { standard, secure, web };
}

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
