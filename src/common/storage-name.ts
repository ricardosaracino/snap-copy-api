import { BadRequestException } from '@nestjs/common';
import { isUtf8 } from 'node:buffer';
import { win32 } from 'node:path';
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

export function decodeStorageBytes(slug: string, minimumLength = 1): Buffer | undefined {

  if (slug.length < minimumLength || slug.length > MAX_ENCODED_LENGTH) {
    return undefined;
  }

  const bytes = Buffer.from(slug, 'base64url');

  // Node's decoder accepts padding, noncanonical trailing bits and the standard Base64 alphabet.
  return bytes.toString('base64url') === slug ? bytes : undefined;
}

export function decodeStorageName(slug: string): string | undefined {

  const bytes = decodeStorageBytes(slug);

  return bytes && isUtf8(bytes) ? bytes.toString('utf8') : undefined;
}

export function displayFilename(filename: string): string {

  // Recognize both path separators on every host. Storage always uses the original slug.
  const name = win32.basename(filename);

  return name && name !== '.' && name !== '..' ? name : 'download';
}

export function decodeDisplayFilename(slug: string): string | undefined {

  const decoded = decodeStorageName(slug);

  return decoded === undefined ? undefined : displayFilename(decoded);
}

export function decodeFilename(slug: string): string {

  const filename = decodeDisplayFilename(slug);

  if (filename === undefined) {
    throw new BadRequestException('Invalid Base64URL slug');
  }

  return filename;
}
