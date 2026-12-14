import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

export function uploadRoot(config: ConfigService): string {

  const value = config.get<string>('UPLOAD_DIR', './uploads');

  const root = resolve(value);

  // Expiry recursively deletes entries. Never sweep the app or a whole volume.
  const toApp = relative(root, process.cwd());

  const containsApp = !isAbsolute(toApp) && toApp.split(sep)[0] !== '..';

  if (!value.trim() || root === parse(root).root || containsApp) {
    throw new Error('UPLOAD_DIR must be a dedicated storage directory');
  }

  return root;
}

export function encodeStorageName(name: string): string {

  if (!name) {
    throw new BadRequestException('Invalid Base64URL storage name');
  }

  return Buffer.from(name).toString('base64url');
}

export function decodeStorageName(encFilename: string): string | undefined {

  const decoded = Buffer.from(encFilename, 'base64url').toString('utf8');

  return decoded && encodeStorageName(decoded) === encFilename ? decoded : undefined;
}

export function decodeFilename(encFilename: string): string {

  const filename = decodeStorageName(encFilename);

  if (filename === undefined) {
    throw new BadRequestException('Invalid Base64URL encFilename');
  }

  return filename;
}

export function storageDirectory(root: string, uuid: string): string {

  return join(root, encodeStorageName(uuid));
}
