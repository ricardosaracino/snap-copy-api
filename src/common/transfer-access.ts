import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { groupId } from './storage-name.js';

const SENDER_LIFETIME_MS = 60 * 60_000;

const TOKEN_BYTES = 32;

const tokenFormat = `[A-Za-z0-9_-]{${Math.ceil((TOKEN_BYTES * 4) / 3)}}`;

const bearer = new RegExp(`^Bearer (${tokenFormat})$`, 'i');

export const grantToken = z.string().regex(new RegExp(`^${tokenFormat}$`));

const tokenDigest = z.string().regex(/^[a-f0-9]{64}$/);

const deliveryAccess = z.strictObject({
  digest: tokenDigest,
  recoveryDigest: tokenDigest,
});

export type DeliveryAccess = z.infer<typeof deliveryAccess>;

export const accessRecord = z
  .strictObject({
    delivery: deliveryAccess.optional(),
    createdAt: z.int(),
    manifestJson: z.string().nullable(),
    expiresAt: z.int().positive(),
    digest: tokenDigest,
    receiveId: groupId.nullish().transform((value) => value ?? undefined),
  })
  .refine(({ delivery, receiveId }) => !!delivery !== !!receiveId);

export type AccessRecord = z.infer<typeof accessRecord>;

export interface Renewal {
  uuid: string;
  digest: string;
  receiveId?: string;
  previous: number;
  now: number;
  submittedAt: number;
  receiveExpiresAt?: number;
  expiresAt: number;
}

export function renewal(
  record: AccessRecord & { uuid: string },
  retention: number,
  now: number,
  receiveExpiresAt?: number,
): Renewal {

  const { uuid, digest, receiveId, expiresAt } = record;

  return {
    uuid,
    digest,
    receiveId,
    previous: expiresAt,
    submittedAt: performance.now(),
    receiveExpiresAt,
    now,
    expiresAt: Math.max(expiresAt, now + Math.max(SENDER_LIFETIME_MS, retention)),
  };
}

function digestBytes(value: string) {

  return createHash('sha256').update(value).digest();
}

export function grantDigest(value: string) {

  return digestBytes(value).toString('hex');
}

export function createGrant() {

  const token = randomBytes(TOKEN_BYTES).toString('base64url');

  return { token, digest: grantDigest(token) };
}

export function checkExpiry(record: AccessRecord) {

  if (record.expiresAt <= Date.now()) {
    throw new NotFoundException();
  }
}

export function requireGrant(token: string | undefined, digest: string) {

  if (!token || !timingSafeEqual(digestBytes(token), Buffer.from(digest, 'hex'))) {
    throw new UnauthorizedException();
  }
}

export function requireSender(record: Pick<AccessRecord, 'digest'>, authorization?: string) {

  requireGrant(bearer.exec(authorization ?? '')?.[1], record.digest);
}
