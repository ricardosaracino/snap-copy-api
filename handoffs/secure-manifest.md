# Secure Copy manifest storage

[API handoffs](README.md) · [SQLite WAL](sqlite-wal.md) · [Current Secure API](../README.md#secure-api-operations) · [Staging checks](https://github.com/ricardosaracino/snap-copy-ops/blob/main/handoffs/sqlite-wal.md#secure-manifest-checks)

The client creates the entire v2 manifest and unlocks the transfer locally. The API stores
the validated object as compact JSON in `transfers.manifest_json`. This applies to Secure
transfers created by senders and by [Reverse Copy](../README.md#reverse-copy).

The [file UUID](file-uuids.md) identifies a publication. Its encrypted name stays in
`files.filename`. Files, names and file UUIDs are separate from the transfer manifest.

## What the row contains

The [strict schema](../src/secure/secure-manifest.ts) checks the version and Argon2id
parameters, plus the unpadded Base64URL salt, nonce and wrapped transfer key.
See the [request example](../README.md#secure-api-operations) and the matching
[test vector](../test/manifest.ts). Only the client handles the passphrase and unwrapped keys.

## HTTP contract

| Request or outcome                            | Required result                                                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Create a Secure transfer                      | Reserve the compact manifest size in both transfer and global limits. Return `413` if it cannot fit.                                  |
| Upload encrypted bytes before the manifest    | Allow the upload. The initial file and manifest can finish in either order.                                                           |
| `GET /secure/manifest/:uuid`                  | `404` while absent or after expiry. Return `200` and the validated object when available.                                             |
| First authorized `PUT /secure/manifest/:uuid` | Validate and store once, then return `201`.                                                                                           |
| Retry with identical validated values         | Return `204`, even if property order or whitespace changed. Do not charge again.                                                      |
| Retry with different, otherwise valid values  | Return `409`. Keep the original unchanged.                                                                                            |
| Invalid request                               | Preserve `400` for invalid JSON or schema, `413` over 1 KiB and `415` for unsupported media or encoding. Keep existing access errors. |
| Damaged stored manifest                       | Preserve `404` for reads and publication attempts. Keep authorized file uploads independent.                                          |

## Implementation

The [service](../src/secure/secure.service.ts) validates incoming and stored objects before
comparing them. The [transfer manager](../src/transfer/transfer-manager.ts) serializes writes,
checks permission and commits the first manifest together with sender renewal. Identical
retries renew access without publishing another receive event.

The first commit converts the reserved bytes to used bytes. A failed transaction retains the
reservation. Startup rebuilds the charge or reservation from the transfer row. Deleting,
replacing or expiring a file leaves the manifest intact. Deleting the transfer removes it.

## Clean installation and acceptance

Follow the [clean installation instructions](sqlite-wal.md#cutover-and-recovery). Verify a
new Secure transfer can accept encrypted uploads before publication of its manifest.

- Use [service tests](../src/secure/secure.service.spec.ts) and [HTTP tests](../src/secure/secure.e2e-spec.ts)
  with a temporary on-disk database. Exercise every outcome above and reject extra fields.
- Race identical and conflicting first writes. Interrupt before commit and after commit before
  the response. A retry must produce one stored value and one capacity charge.
- Create a populated Secure transfer. Restart the API and unlock it with the original client
  and key. Verify the filename, preview and downloaded bytes. Repeat with a missing manifest
  published after restart for a normal Secure transfer.
- Verify Standard transfers never accept a manifest and a restart never reopens Reverse Copy
  writes.
