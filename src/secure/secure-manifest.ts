import { NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { TRANSFER_JSON_BYTES } from '../transfer/transfer-limits.js';

const format = {
  version: 2,
  kdf: { algorithm: 'Argon2id', iterations: 2, memoryMiB: 64 },
} as const;

// Unpadded Base64URL for 16, 24 and 48 bytes. The salt ends with four zero padding bits.
export const secureManifest = z.strictObject({
  version: z.literal(format.version),
  kdf: z.strictObject({
    algorithm: z.literal(format.kdf.algorithm),
    iterations: z.literal(format.kdf.iterations),
    memoryMiB: z.literal(format.kdf.memoryMiB),
  }),
  salt: z.string().regex(/^[A-Za-z0-9_-]{21}[AQgw]$/),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
  wrappedTransferKey: z.string().regex(/^[A-Za-z0-9_-]{64}$/),
});

// The API stores compact JSON. All three variable fields have fixed ASCII lengths.
export const storedManifestBytes = Buffer.byteLength(
  JSON.stringify({
    ...format,
    salt: 'A'.repeat(22),
    nonce: 'A'.repeat(32),
    wrappedTransferKey: 'A'.repeat(64),
  }),
);

export function requireManifest(json: string | null) {

  if (json && Buffer.byteLength(json) <= TRANSFER_JSON_BYTES) {
    try {

      return secureManifest.parse(JSON.parse(json));

    } catch {
      // Do not expose stored values or parser diagnostics.
    }
  }

  throw new NotFoundException();
}
