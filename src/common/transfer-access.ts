import { ConflictException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { ACCESS_FILE } from '../transfer/transfer-paths.js';
import type { Transfer, TransferStorage } from '../transfer/transfer-storage.js';
import {
  ensureDirectory,
  ignoreMissing,
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  readRegularFile,
} from './file-system.js';
import { OperationQueue } from './operation-queue.js';

const accessWrites = new OperationQueue();

const SENDER_LIFETIME_MS = 60 * 60_000;

const ACCESS_RECORD_LIMIT = 512;

const WRITE_TOKEN_BYTES = 32;

const accessRecord = z.strictObject({
  expiresAt: z.int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});

export type AccessRecord = z.infer<typeof accessRecord>;

function digest(value: string) {

  return createHash('sha256').update(value).digest();
}

export async function createTransfer(storage: TransferStorage, directory: string) {

  const { root, retention, budget, manifestBytes } = storage;

  await ensureDirectory(root);

  if (await lstat(directory).catch(ignoreMissing)) {
    throw new ConflictException();
  }

  const temporary = join(root, '.creating-' + randomUUID());

  const writeToken = randomBytes(WRITE_TOKEN_BYTES).toString('base64url');

  const record = {
    expiresAt: Date.now() + retention,
    digest: digest(writeToken).toString('hex'),
  };

  const data = Buffer.from(JSON.stringify(record));

  budget.reserve(data.length, manifestBytes);

  let created = false;

  try {

    await mkdir(temporary, { mode: PRIVATE_DIRECTORY_MODE });
    created = true;
    await writeFile(join(temporary, ACCESS_FILE), data, {
      flag: 'wx',
      mode: PRIVATE_FILE_MODE,
    });
    await rename(temporary, directory);

  } catch (error) {

    budget.reserved -= manifestBytes;

    if (created) {
      await storage.discard(temporary, data.length, true);
    } else {
      budget.used -= data.length;
    }

    throw error;
  }

  const expiresAt = new Date(record.expiresAt).toISOString();

  return { record, accessBytes: data.length, response: { expiresAt, writeToken } };
}

export async function readAccess(path: string, expected?: AccessRecord): Promise<AccessRecord> {

  const data = await readRegularFile(path, ACCESS_RECORD_LIMIT);

  if (!data) {
    throw new NotFoundException();
  }

  let record: AccessRecord;

  try {

    record = accessRecord.parse(JSON.parse(data.toString('utf8')));

  } catch {

    // Keep parser errors and fragments of credentials out of the logs.
    throw new NotFoundException();
  }

  if (expected && (record.digest !== expected.digest || record.expiresAt !== expected.expiresAt)) {
    throw new NotFoundException();
  }

  return record;
}

// A sweep must see the result of any renewal already in progress.
export function hasActiveAccess(path: string) {

  return accessWrites.run(path, async () => {

    try {

      return (await readAccess(path)).expiresAt > Date.now();

    } catch (error) {

      if (error instanceof NotFoundException) {
        return false;
      }

      throw error;
    }
  });
}

export function checkExpiry(record: AccessRecord) {

  if (record.expiresAt <= Date.now()) {
    throw new NotFoundException();
  }
}

export function requireSender(record: AccessRecord, authorization: string) {

  const token = /^Bearer ([a-z\d_-]{43})$/i.exec(authorization)?.[1];

  if (!token || !timingSafeEqual(digest(token), Buffer.from(record.digest, 'hex'))) {
    throw new UnauthorizedException();
  }
}

// Called under the transfer lock only after the authenticated operation succeeds.
export function renewAccess(transfer: Transfer, storage: TransferStorage) {

  return accessWrites.run(transfer.record, () => persistRenewal(transfer, storage));
}

async function persistRenewal(transfer: Transfer, storage: TransferStorage) {

  const path = transfer.record;

  const record = await readAccess(path, transfer);

  checkExpiry(record);

  const expiresAt = Date.now() + Math.max(SENDER_LIFETIME_MS, storage.retention);

  if (expiresAt <= record.expiresAt) {
    return;
  }

  await ensureDirectory(transfer.staging);

  const temporary = join(transfer.staging, randomUUID());

  const updated = { expiresAt, digest: record.digest };

  const data = Buffer.from(JSON.stringify(updated));

  // Keep the current deadline if there is no room for the atomic replacement.
  // Even a completely full store must allow authenticated reads and deletion.
  if (data.length > storage.budget.available) {
    return;
  }

  storage.budget.reserve(data.length);

  try {

    await writeFile(temporary, data, { flag: 'wx', mode: PRIVATE_FILE_MODE });
    checkExpiry(record);
    await rename(temporary, path);

  } catch (error) {

    await storage.discard(temporary, data.length);

    throw error;
  }

  storage.budget.used -= transfer.accessBytes;

  transfer.accessBytes = data.length;
  transfer.expiresAt = expiresAt;
}
