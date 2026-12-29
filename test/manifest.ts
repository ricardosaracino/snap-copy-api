// Fixed v2 test vector shared by the API and web compatibility tests.
export const manifestFixture = {
  version: 2,
  kdf: { algorithm: 'Argon2id', iterations: 2, memoryMiB: 64 },
  salt: 'CAgICAgICAgICAgICAgICA',
  nonce: 'CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJ',
  wrappedTransferKey: 'BWv69VQUnOmGa3ZGn3Uff4O-tWMJ91Xdmk8rA0uPNmN-Y0E72FVupmNeh0yXWHsw',
} as const;

export const manifestBytes = Buffer.byteLength(JSON.stringify(manifestFixture));
