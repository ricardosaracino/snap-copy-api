import { BadRequestException } from '@nestjs/common';
import { FilenameTooLongException } from '../common/upload-errors.js';

const STREAM_HEADER_BYTES = 24;

const RECORD_TAG_BYTES = 17;

const RECORD_SIZE = 1024 ** 2;

// One byte of filename plus the nonce and authentication tag encodes to 55 characters.
const MIN_ENCRYPTED_NAME_LENGTH = 55;

const MAX_ENCRYPTED_NAME_LENGTH = 255;

export const minimumEncryptedBytes = STREAM_HEADER_BYTES + RECORD_TAG_BYTES;

export function encryptedFileLimit(fileBytes: number) {

  return fileBytes + STREAM_HEADER_BYTES + Math.ceil(fileBytes / RECORD_SIZE) * RECORD_TAG_BYTES;
}

// Secure multipart names contain the nonce and authenticated ciphertext in unpadded Base64URL.
export function requireSecureName(name: string): void {

  if (name.length > MAX_ENCRYPTED_NAME_LENGTH) {
    throw new FilenameTooLongException('Invalid encrypted filename');
  }

  if (
    name.length < MIN_ENCRYPTED_NAME_LENGTH ||
    Buffer.from(name, 'base64url').toString('base64url') !== name
  ) {
    throw new BadRequestException('Invalid encrypted filename');
  }
}
