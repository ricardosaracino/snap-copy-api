# Sender recovery for API

[Project handoffs](README.md) · [Shared feature brief](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/handoffs/sender-recovery.md) · [HTTP contract](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/HTTP.md)

## Goal

Restore management of the same Standard or Secure transfer after a page reload. The transfer
deadline is the only expiry for the current private sender link. Reverse Copy is separate.

## Implementation

[Delivery](../src/transfer/delivery.ts) issues separate write, receipt and recovery tokens.
Web keeps the last token in the sender URL fragment. Redeeming it in the body of
`POST /transfer/:uuid/recover` (add `/secure` for Secure Copy) replaces all three tokens. The
[SQLite worker](../src/database/sqlite.worker.ts) commits their digests in one transaction.
The previous writer, receipt token and link stop working. Rotation never extends retention.
Treat this address as full sender access. Never include it in a recipient link, QR code or log.

Read `GET /transfer/:uuid/status` using the same mode prefix and the new receipt token.
Use the new write token for edits. Secure Copy still needs the original key to unlock the manifest locally.
Private keys and pending local uploads cannot be recovered. If the redemption response is
lost after commit, the spent address cannot be reused.

## Verification

[Route tests](../src/transfer/transfer-routes.spec.ts) check the creation response.
[Delivery tests](../src/transfer/delivery.e2e-spec.ts) passed in both modes, covering concurrent
redemption, replay rejection, replacement writer access, restart, unchanged expiry and TLS.
Before deployment, prepare clean schema 4 storage and verify [RCV](https://github.com/ricardosaracino/snap-copy-proposal/blob/main/TESTING.md#scenarios)
through the production proxy. Unreleased.
