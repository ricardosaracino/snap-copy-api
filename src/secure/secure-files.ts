import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { containsPath, MAX_ENCODED_LENGTH, storageRoot } from '../common/storage-name.js';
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

// The UI encodes the nonce and authenticated filename as one unpadded Base64URL token.
// It is binary rather than UTF-8 and must never be encoded a second time.
export function secureName(encFilename: string): string | undefined {

  if (encFilename.length > MAX_ENCODED_LENGTH || encFilename.length < MIN_ENCRYPTED_NAME_LENGTH) {
    return undefined;
  }

  const data = Buffer.from(encFilename, 'base64url');

  return data.toString('base64url') === encFilename ? encFilename : undefined;
}

export function requireSecureName(encFilename: string) {

  if (encFilename.length > MAX_ENCODED_LENGTH) {
    throw new FilenameTooLongException('Invalid encrypted filename');
  }

  if (!secureName(encFilename)) {
    throw new BadRequestException('Invalid encrypted filename');
  }

  return encFilename;
}

export function secureRoot(config: ConfigService, standard: string): string {

  const root = storageRoot(config, 'SECURE_UPLOAD_DIR', './secure-uploads');

  if (containsPath(root, standard) || containsPath(standard, root)) {
    throw new Error('SECURE_UPLOAD_DIR must be separate from UPLOAD_DIR');
  }

  return root;
}
