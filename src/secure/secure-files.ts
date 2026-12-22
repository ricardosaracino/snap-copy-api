import { BadRequestException } from '@nestjs/common';
import { decodeStorageBytes, MAX_ENCODED_LENGTH } from '../common/storage-name.js';
import { FilenameTooLongException } from '../common/upload-errors.js';

const STREAM_HEADER_BYTES = 24;

const RECORD_TAG_BYTES = 17;

const RECORD_SIZE = 1024 ** 2;

// One byte of filename plus the nonce and authentication tag encodes to 55 characters.
const MIN_ENCRYPTED_NAME_LENGTH = 55;

export const minimumEncryptedBytes = STREAM_HEADER_BYTES + RECORD_TAG_BYTES;

export function encryptedFileLimit(fileBytes: number) {

  return fileBytes + STREAM_HEADER_BYTES + Math.ceil(fileBytes / RECORD_SIZE) * RECORD_TAG_BYTES;
}

// The UI encodes the nonce and authenticated filename as one unpadded Base64URL slug.
// It is binary rather than UTF-8 and must never be encoded a second time.
export function secureName(slug: string): string | undefined {

  return decodeStorageBytes(slug, MIN_ENCRYPTED_NAME_LENGTH) ? slug : undefined;
}

export function requireSecureName(slug: string) {

  if (slug.length > MAX_ENCODED_LENGTH) {
    throw new FilenameTooLongException('Invalid encrypted filename');
  }

  if (!secureName(slug)) {
    throw new BadRequestException('Invalid encrypted filename');
  }

  return slug;
}
