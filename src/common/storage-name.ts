import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { isUtf8 } from 'node:buffer';
import { isAbsolute, parse, relative, resolve, sep, win32 } from 'node:path';
import { z } from 'zod';
import { FilenameTooLongException } from './upload-errors.js';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export const groupId = z.string().toLowerCase().regex(UUID);

export function requireGroupId(value: string): string {

  const id = groupId.safeParse(value);

  if (!id.success) {
    throw new BadRequestException('Expected a UUID');
  }

  return id.data;
}

// Each group and filename must fit one path component after unpadded Base64URL encoding.
export const MAX_ENCODED_LENGTH = 255;

const MAX_NAME_BYTES = Math.floor((MAX_ENCODED_LENGTH * 3) / 4);

export function uploadRoot(config: ConfigService): string {

  return storageRoot(config, 'UPLOAD_DIR', './uploads');
}

export function containsPath(parent: string, child: string): boolean {

  const path = relative(parent, child);

  return !isAbsolute(path) && path.split(sep)[0] !== '..';
}

export function storageRoot(config: ConfigService, key: string, fallback: string): string {

  const value = config.get<string>(key, fallback);

  const root = resolve(value);

  // Expiry recursively deletes entries. Never sweep the app or a whole volume.
  if (!value.trim() || root === parse(root).root || containsPath(root, process.cwd())) {
    throw new Error(`${key} must be a dedicated storage directory`);
  }

  const web = resolve(config.get<string>('WEB_ROOT', './public'));

  if (containsPath(root, web) || containsPath(web, root)) {
    throw new Error(`${key} must be separate from WEB_ROOT`);
  }

  return root;
}

export function encodeStorageName(name: string): string {

  if (!name) {
    throw new BadRequestException('Invalid Base64URL storage name');
  }

  const bytes = Buffer.from(name);

  if (bytes.length > MAX_NAME_BYTES) {
    throw new FilenameTooLongException(`Filenames must fit in ${MAX_NAME_BYTES} UTF-8 bytes`);
  }

  return bytes.toString('base64url');
}

export function decodeStorageName(encFilename: string): string | undefined {

  if (!encFilename || encFilename.length > MAX_ENCODED_LENGTH) {
    return undefined;
  }

  const bytes = Buffer.from(encFilename, 'base64url');

  // Node's decoder accepts padding, noncanonical trailing bits and the standard Base64 alphabet.
  return isUtf8(bytes) && bytes.toString('base64url') === encFilename
    ? bytes.toString('utf8')
    : undefined;
}

export function decodeDisplayFilename(encFilename: string): string | undefined {

  const decoded = decodeStorageName(encFilename);

  if (decoded === undefined) {
    return undefined;
  }

  // Recognize both path separators on every host. Storage always uses the original token.
  const name = win32.basename(decoded);

  return name && name !== '.' && name !== '..' ? name : 'download';
}

export function decodeFilename(encFilename: string): string {

  const filename = decodeDisplayFilename(encFilename);

  if (filename === undefined) {
    throw new BadRequestException('Invalid Base64URL encFilename');
  }

  return filename;
}
