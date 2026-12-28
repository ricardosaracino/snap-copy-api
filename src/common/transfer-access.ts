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
  readStoredJson,
} from './file-system.js';
import { OperationQueue } from './operation-queue.js';
import { groupId } from './storage-name.js';

const accessWrites = new OperationQueue();

const SENDER_LIFETIME_MS = 60 * 60_000;

const ACCESS_RECORD_LIMIT = 512;

const TOKEN_BYTES = 32;

const tokenFormat = `[A-Za-z0-9_-]{${Math.ceil((TOKEN_BYTES * 4) / 3)}}`;

const bearer = new RegExp(`^Bearer (${tokenFormat})$`, 'i');

export const grantToken = z.string().regex(new RegExp(`^${tokenFormat}$`));

const accessRecord = z.strictObject({
  expiresAt: z.int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  receiveId: groupId.optional(),
});

type AccessRecord = z.infer<typeof accessRecord>;

export interface StoredAccess extends AccessRecord {
  accessBytes: number;
}

export function grantDigest(value: string) {

  return createHash('sha256').update(value).digest();
}

export function createGrant() {

  const token = randomBytes(TOKEN_BYTES).toString('base64url');

  return { token, digest: grantDigest(token).toString('hex') };
}

export async function createTransfer(
  storage: TransferStorage,
  directory: string,
  receiveId?: string,
) {

  const { root, retention, budget, manifestBytes } = storage;

  await ensureDirectory(root);

  if (await lstat(directory).catch(ignoreMissing)) {
    throw new ConflictException();
  }

  const temporary = join(root, '.creating-' + randomUUID());

  const grant = createGrant();

  const record = {
    expiresAt: Date.now() + retention,
    digest: grant.digest,
    receiveId,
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

  return {
    record: { ...record, accessBytes: data.length },
    response: { expiresAt, writeToken: grant.token },
  };
}

export async function readAccess(path: string, expected?: AccessRecord): Promise<StoredAccess> {

  const data = await readStoredJson(path, ACCESS_RECORD_LIMIT, accessRecord);

  if (!data) {
    throw new NotFoundException();
  }

  const record = data.value;

  if (
    expected &&
    (record.digest !== expected.digest ||
      record.expiresAt !== expected.expiresAt ||
      record.receiveId !== expected.receiveId)
  ) {
    throw new NotFoundException();
  }

  return { ...record, accessBytes: data.size };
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

export function requireSender(record: AccessRecord, authorization?: string) {

  const token = bearer.exec(authorization ?? '')?.[1];

  if (!token || !timingSafeEqual(grantDigest(token), Buffer.from(record.digest, 'hex'))) {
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

  const updated = { expiresAt, digest: record.digest, receiveId: record.receiveId };

  const data = Buffer.from(JSON.stringify(updated));

  // Even a completely full store must allow authenticated reads and deletion.
  if (data.length > storage.budget.available) {
    return;
  }

  const temporary = join(transfer.staging, randomUUID());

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
