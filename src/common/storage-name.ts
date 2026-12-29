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

// Preserve the v2 URL slug limit independently of the UUID storage layout.
export const MAX_ENCODED_LENGTH = 255;

const MAX_NAME_BYTES = Math.floor((MAX_ENCODED_LENGTH * 3) / 4);

export function encodeFilename(name: string): string {

  if (!name) {
    throw new BadRequestException('Invalid filename');
  }

  const bytes = Buffer.from(name);

  if (bytes.length > MAX_NAME_BYTES) {
    throw new FilenameTooLongException(`Filenames must fit in ${MAX_NAME_BYTES} UTF-8 bytes`);
  }

  return bytes.toString('base64url');
}

export function decodeSlugBytes(slug: string, minimumLength = 1): Buffer | undefined {

  if (slug.length < minimumLength || slug.length > MAX_ENCODED_LENGTH) {
    return undefined;
  }

  const bytes = Buffer.from(slug, 'base64url');

  // Node's decoder accepts padding, noncanonical trailing bits and the standard Base64 alphabet.
  return bytes.toString('base64url') === slug ? bytes : undefined;
}

export function displayFilename(filename: string): string {

  // Recognize both path separators on every host. The slug identifies the full original name.
  const name = win32.basename(filename);

  return name && name !== '.' && name !== '..' ? name : 'download';
}

export function decodeFilename(slug: string): string {

  const bytes = decodeSlugBytes(slug);

  if (!bytes || !isUtf8(bytes)) {
    throw new BadRequestException('Invalid Base64URL slug');
  }

  return bytes.toString('utf8');
}
