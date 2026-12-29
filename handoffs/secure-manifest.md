# Store the Secure Copy manifest in SQLite

[API handoffs](README.md) · [SQLite WAL](sqlite-wal.md) · [Current Secure API](../README.md#secure-api-operations) · [Staging checks](https://github.com/ricardosaracino/snap-copy-ops/blob/main/handoffs/sqlite-wal.md#secure-manifest-checks)

**Scope — existing v2 Secure Copy, including Secure Reverse Copy.** Replace the per-transfer
`manifest.json` file with one nullable `transfers.manifest_json` column in SQLite. The browser
still produces the manifest and uses it to unlock the transfer locally. Existing clients send and
receive the same JSON. This handoff changes storage only.

The [file UUID](sqlite-wal.md#file-uuids) identifies a file for requests and storage. Keep its
encrypted name in `files.filename` for client-side name, original and preview decryption.
The manifest remains transfer-scoped. Do not add file UUIDs, filenames or a file list to it.
The file response changes independently of this manifest contract.

## What the row contains

Use compact UTF-8 JSON text after validation with the existing
[secureManifest schema](../src/secure/secure-manifest.ts). Keep the entire object together.
The API never needs to query individual encryption fields.

| Field                | Meaning                                                                  |
| -------------------- | ------------------------------------------------------------------------ |
| `version`            | Current manifest format, version 2                                       |
| `kdf`                | Existing Argon2id parameters for deriving the wrapping key on the client |
| `salt`               | Input to the client's key derivation                                     |
| `nonce`              | Nonce used to wrap the transfer key                                      |
| `wrappedTransferKey` | Encrypted transfer key that the client unwraps locally                   |

Keep the passphrase, unwrapped keys, file list, filenames and access credentials out of this
object. Never log the manifest or its values. A Standard row must always have a null manifest.
For Secure rows, null means publication is pending. A malformed stored value is a fault and
must never be treated as an empty slot.

### Example manifest

This is the [existing test fixture](../test/manifest.ts). Store the validated object as compact
JSON and preserve the same fields in the response.

```json
{
  "version": 2,
  "kdf": {
    "algorithm": "Argon2id",
    "iterations": 2,
    "memoryMiB": 64
  },
  "salt": "CAgICAgICAgICAgICAgICA",
  "nonce": "CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJ",
  "wrappedTransferKey": "BWv69VQUnOmGa3ZGn3Uff4O-tWMJ91Xdmk8rA0uPNmN-Y0E72FVupmNeh0yXWHsw"
}
```

## Preserve the HTTP contract

Use the existing [controller](../src/secure/secure.controller.ts), [service](../src/secure/secure.service.ts)
and transfer lock. Keep the same authorization, transfer expiry, renewal and
`Transfer-Expires-At` response rules. Return a JSON object on reads, avoiding double encoding.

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

1. Keep the existing strict v2 validation, uncompressed `application/json` limit and
   [fixture](../test/manifest.ts). Normalize incoming and stored values using the same schema
   before comparing them. Never compare raw request strings.
2. Within the existing per-transfer operation queue, recheck expiry, the write token and any
   active receive permission. Use a short transaction to set `manifest_json` only when the
   correct Secure row is active and the column is null. If it already exists, compare its
   validated value. Never overwrite it, even when two requests arrive together.
3. Convert the existing `storedManifestBytes` reservation to used bytes exactly once on commit.
   Keep the reservation on failure. Rebuild used or reserved bytes on restart. Preserve renewal
   for accepted writes, including identical retries. A rejected write cannot renew access.
   Publish the existing receive change only after the first successful commit.
4. Remove the manifest staging, rename and disk read paths after migration. Changing, replacing,
   deleting or expiring an individual file leaves the manifest intact. Revoke access at transfer
   expiry or deletion. Remove the manifest with its transfer row and release any unused reservation.

## Migration and acceptance

Run the [offline import](sqlite-wal.md#cutover-and-recovery) before enabling the new reader.
Validate every existing manifest. Preserve pending publications as null and stop on corrupt or
conflicting input. Do not generate a key, rewrap the transfer key or rewrite encrypted files.

- Use [service tests](../src/secure/secure.service.spec.ts) and [HTTP tests](../src/secure/secure.e2e-spec.ts)
  with a temporary on-disk database. Exercise every outcome above and reject extra fields.
- Race identical and conflicting first writes. Interrupt before commit and after commit before
  the response. A retry must produce one stored value and one capacity charge.
- Import a populated Secure transfer. Restart the API and unlock it with the original client
  and key. Verify the filename, preview and downloaded bytes. Repeat with a missing manifest
  published after restart for a normal Secure transfer.
- Verify Standard transfers never accept a manifest and a restart never reopens Reverse Copy
  writes. Check that new transfers create no `manifest.json` files.
