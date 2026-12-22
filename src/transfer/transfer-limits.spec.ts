import { ConfigService } from '@nestjs/config';
import { TransferLimits } from './transfer-limits.js';

describe('Transfer limits', () => {
  const keys = [
    'MAX_FILE_BYTES', 'MAX_FILES_PER_TRANSFER', 'MAX_TRANSFER_BYTES', 'MAX_STORAGE_BYTES',
    'MAX_CONCURRENT_UPLOADS', 'MAX_ACTIVE_TRANSFERS', 'UPLOAD_RETENTION_MINUTES',
  ];

  beforeEach(() => {
    for (const key of keys) {
      vi.stubEnv(key, undefined);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function limits(values: Record<string, string> = {}) {
    return new TransferLimits(new ConfigService(values));
  }

  it('defaults to 100 MB plus the Secure header and one tag per chunk', () => {
    expect(limits()).toMatchObject({
      fileBytes: 100_000_000,
      encryptedBytes: 100_001_656,
      retention: 60 * 60_000,
      files: 1_000,
      transferBytes: 1024 ** 3,
      transfers: 10_000,
      uploads: 16,
      budget: { limit: 10 * 1024 ** 3, used: 0 },
    });
    expect(limits({ MAX_FILE_BYTES: '1048576' }).encryptedBytes).toBe(1_048_576 + 41);
    expect(limits({ MAX_FILE_BYTES: '1048577' }).encryptedBytes).toBe(1_048_577 + 58);
  });

  it('uses only the shared storage setting for both modes', () => {
    expect(limits({ SECURE_STORAGE_BYTES: '99' }).budget.limit).toBe(10 * 1024 ** 3);
    expect(limits({ MAX_STORAGE_BYTES: '100' }).budget.limit).toBe(100);
  });

  it.each(keys)('rejects invalid values for %s', key => {
    for (const value of ['', ' ', '0', '-1', '1.5', '1e3', '0x10', 'NaN', 'Infinity', '1e309', 'invalid', '9007199254740992']) {
      expect(() => limits({ [key]: value })).toThrow(key);
    }
  });

  it.each(['144000000000', '9007199254740991'])('rejects an unrepresentable expiry for %s minutes', minutes => {
    expect(() => limits({ UPLOAD_RETENTION_MINUTES: minutes }))
      .toThrow('UPLOAD_RETENTION_MINUTES must be a positive integer with a valid expiry date');
  });
});
