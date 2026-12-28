import type { PayloadTooLargeException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import {
  ActiveTransferLimitException,
  ConcurrentUploadLimitException,
  StorageFullException,
} from '../common/upload-errors.js';
import { encryptedFileLimit } from '../secure/secure-files.js';

const GIBIBYTE = 1024 ** 3;

export const TRANSFER_JSON_BYTES = 1024;

// Keep the reason with the limit when several budgets apply to the same stream.
export interface UploadLimit {
  readonly bytes: number;
  readonly exception: new () => PayloadTooLargeException;
}

function positive(config: ConfigService, key: string, fallback: number): number {

  const value = String(config.get(key, fallback)).trim();

  const number = Number(value);

  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number <= 0) {
    throw new Error(`${key} must be a positive integer`);
  }

  return number;
}

// Both storage roots share this counter. Reserve each chunk before writing it.
class StorageBudget {

  used = 0;

  // Keep future manifests separate from bytes already written or in flight.
  reserved = 0;

  constructor(readonly limit: number) {
  }

  get available() {

    return this.limit - this.used - this.reserved;
  }

  // Adjust the space held for a manifest in the same step as charging its write or access record.
  reserve(bytes: number, reservationDelta = 0) {

    if (bytes + reservationDelta > this.available) {
      throw new StorageFullException();
    }

    this.reserved += reservationDelta;
    this.used += bytes;
  }
}

export class TransferLimits {

  readonly budget: StorageBudget;

  readonly retention: number;

  readonly fileBytes: number;

  readonly encryptedBytes: number;

  readonly files: number;

  readonly transferBytes: number;

  readonly uploads: number;

  readonly transfers: number;

  private writers = 0;

  private groups = 0;

  constructor(config: ConfigService) {

    this.retention = positive(config, 'UPLOAD_RETENTION_MINUTES', 60) * 60_000;

    if (!Number.isFinite(new Date(Date.now() + this.retention).getTime())) {
      throw new Error(
        'UPLOAD_RETENTION_MINUTES must be a positive integer with a valid expiry date',
      );
    }

    this.fileBytes = positive(config, 'MAX_FILE_BYTES', 100_000_000);
    this.encryptedBytes = encryptedFileLimit(this.fileBytes);

    if (!Number.isSafeInteger(this.encryptedBytes + 1)) {
      throw new Error('MAX_FILE_BYTES is too large for encrypted uploads');
    }

    this.files = positive(config, 'MAX_FILES_PER_TRANSFER', 1_000);
    this.transferBytes = positive(config, 'MAX_TRANSFER_BYTES', GIBIBYTE);
    this.uploads = positive(config, 'MAX_CONCURRENT_UPLOADS', 16);
    this.transfers = positive(config, 'MAX_ACTIVE_TRANSFERS', 10_000);

    this.budget = new StorageBudget(positive(config, 'MAX_STORAGE_BYTES', 10 * GIBIBYTE));
  }

  acquireTransfer(restored = false) {

    if (!restored && this.groups >= this.transfers) {
      throw new ActiveTransferLimitException();
    }

    this.groups++;
  }

  releaseTransfer() {

    this.groups--;
  }

  acquireUpload() {

    if (this.writers >= this.uploads) {
      throw new ConcurrentUploadLimitException();
    }

    this.writers++;
  }

  releaseUpload() {

    this.writers--;
  }
}
