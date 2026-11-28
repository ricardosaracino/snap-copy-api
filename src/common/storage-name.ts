import { BadRequestException } from '@nestjs/common';
import { join } from 'node:path';

export function decodeStorageName(encFilename: string): string | undefined {

  if (encFilename.length === 0) {
    return undefined;
  }

  const decoded = Buffer.from(encFilename, 'base64url').toString('utf8');

  if (Buffer.from(decoded, 'utf8').toString('base64url') !== encFilename) {
    return undefined;
  }

  return decoded;
}

export function decodeFilename(encFilename: string): string {

  const filename = decodeStorageName(encFilename);

  if (filename === undefined) {
    throw new BadRequestException('Invalid Base64URL encFilename');
  }

  return filename;
}

export function storageDirectory(root: string, uuid: string): string {

  if (uuid.length === 0) {
    throw new BadRequestException('Invalid Base64URL storage name');
  }

  return join(root, Buffer.from(uuid, 'utf8').toString('base64url'));
}
