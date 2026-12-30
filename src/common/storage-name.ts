import { BadRequestException } from '@nestjs/common';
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

export const fileUuidSchema = z.uuidv4().lowercase();

export function requireFileUuid(value: string): void {

  if (!fileUuidSchema.safeParse(value).success) {
    throw new BadRequestException('Expected a lowercase file UUID v4');
  }
}

const MAX_NAME_BYTES = 191;

export function requireFilename(name: string): void {

  if (!name) {
    throw new BadRequestException('Invalid filename');
  }

  if (Buffer.byteLength(name) > MAX_NAME_BYTES) {
    throw new FilenameTooLongException(`Filenames must fit in ${MAX_NAME_BYTES} UTF-8 bytes`);
  }
}

export function displayFilename(filename: string): string {

  // Recognize both path separators on every host.
  const name = win32.basename(filename);

  return name && name !== '.' && name !== '..' ? name : 'download';
}
