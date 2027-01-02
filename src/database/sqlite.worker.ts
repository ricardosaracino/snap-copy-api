import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parentPort } from 'node:worker_threads';
import type { AccessRecord, Renewal } from '../common/transfer-access.js';
import type {
  DeliveryAction,
  DeliveryResult,
  ExpiredFile,
  FileRecord,
  Mutation,
  ReceiptRow,
} from '../transfer/file-metadata.store.js';
import type { TransferMode } from '../transfer/transfer-routes.js';

interface Open {
  kind: 'open';
  path: string;
  identity: string;
  install: boolean;
  schema: string;
}

export type Command =
  | Open
  | { kind: 'delivery'; mode: TransferMode; uuid: string; action: DeliveryAction }
  | { kind: 'receipts'; mode: TransferMode; uuid: string }
  | { kind: 'create'; mode: TransferMode; uuid: string; record: AccessRecord }
  | { kind: 'transfer'; mode: TransferMode; uuid: string }
  | { kind: 'commit'; mode: TransferMode; change: Renewal; mutation?: Mutation }
  | { kind: 'expiredTransfers'; mode: TransferMode; now: number }
  | { kind: 'list'; mode: TransferMode; uuid: string; now?: number }
  | { kind: 'groups'; mode: TransferMode }
  | { kind: 'get'; mode: TransferMode; uuid: string; fileUuid: string }
  | { kind: 'byName'; mode: TransferMode; uuid: string; filename: string }
  | { kind: 'uuidExists'; fileUuid: string }
  | {
      kind: 'expired';
      mode: TransferMode;
      uuid?: string;
      now: number;
      after: number;
      id: number;
      limit: number;
    }
  | { kind: 'remove'; id: number }
  | { kind: 'clear'; mode: TransferMode; uuid: string }
  | { kind: 'close' };

// Read all UTF-8 bytes, including embedded NULs, without truncating the stored name.
export type FileRow = Omit<FileRecord, 'filename' | 'burn'> & {
  filename: Uint8Array;
  burn: number;
};

export interface Results {
  open: { engine: string; schema: number };
  delivery: DeliveryResult;
  receipts: ReceiptRow[];
  create: boolean;
  transfer:
    | (Omit<AccessRecord, 'delivery' | 'receiveId'> & {
        receiveId: string | null;
        deliveryJson: string | null;
      })
    | undefined;
  commit: 'committed' | 'expired' | 'closed';
  expiredTransfers: { uuid: string }[];
  list: FileRow[];
  groups: { uuid: string }[];
  get: FileRow | undefined;
  byName: FileRow | undefined;
  uuidExists: boolean;
  expired: ExpiredFile[];
  remove: void;
  clear: void;
  close: void;
}

const SCHEMA_VERSION = 4;

let db: DatabaseSync;
let queries: ReturnType<typeof prepareQueries>;

function transaction<T>(action: () => T) {

  db.exec('BEGIN IMMEDIATE');

  try {

    const result = action();

    db.exec('COMMIT');

    return result;

  } catch (error) {

    if (db.isTransaction) {
      db.exec('ROLLBACK');
    }

    throw error;
  }
}

function scalar(sql: string) {

  return Object.values(db.prepare(sql).get() ?? {})[0];
}

function open(command: Open) {

  // Even first install opens a pre-created, exclusive file. Never let SQLite create one.
  const url = pathToFileURL(command.path);

  db = new DatabaseSync(url.href + '?mode=rw');

  const engine = String(scalar('SELECT sqlite_version()'));

  const [major, minor, patch] = engine.split('.').map(Number);

  if (!(major > 3 || (major === 3 && (minor > 51 || (minor === 51 && patch >= 3))))) {
    throw new Error('SQLite 3.51.3 or newer required');
  }

  // Check identity before changing the journal mode of an unrelated file.
  if (!command.install) {
    if (scalar('PRAGMA user_version') !== SCHEMA_VERSION) {
      throw new Error('SQLite schema version unsupported');
    }

    if (scalar('SELECT identity FROM installation') !== command.identity) {
      throw new Error('SQLite identity mismatch');
    }
  }

  const settings = [
    ['busy_timeout', 5000, 5000],
    ['journal_mode', 'WAL', 'wal'],
    ['synchronous', 'FULL', 2],
    ['foreign_keys', 'ON', 1],
  ] as const;

  for (const [key, setting, expected] of settings) {
    db.exec(`PRAGMA ${key} = ${setting}`);

    if (scalar('PRAGMA ' + key) !== expected) {
      throw new Error('SQLite setting rejected: ' + key);
    }
  }

  if (command.install) {
    transaction(() => {

      db.exec(command.schema);

      db.prepare('INSERT INTO installation VALUES (1, ?)').run(command.identity);

      db.exec('PRAGMA user_version = ' + SCHEMA_VERSION);
    });
  }

  const schema = Number(scalar('PRAGMA user_version'));

  if (
    schema !== SCHEMA_VERSION ||
    Number(scalar('PRAGMA wal_autocheckpoint')) <= 0 ||
    scalar('PRAGMA quick_check') !== 'ok' ||
    db.prepare('PRAGMA foreign_key_check').get()
  ) {
    throw new Error('SQLite integrity check failed');
  }

  // Validate every query at startup and reuse its statement for the connection lifetime.
  queries = prepareQueries();

  // Only fully sent downloads can still be acknowledged after a restart.
  db.exec(`DELETE FROM delivery_claims WHERE stage = 'streaming'`);

  return { engine, schema };
}

function prepareQueries() {

  const select = `
    SELECT f.id, f.uuid, f.burn, CAST(f.filename AS BLOB) AS filename, f.size_bytes AS size,
      f.thumbnail_bytes AS thumbnailBytes, f.thumbnail_large_bytes AS thumbnailLargeBytes,
      f.created_at AS createdAt, f.expires_at AS expiresAt
    FROM files f
  `;

  const transfer = ' JOIN transfers t ON t.id = f.transfer_id WHERE t.mode = ?';

  const group = transfer + ' AND t.uuid = ?';

  // Read the full row only after acquiring the transfer lock and checking for replacement.
  const expired = `
    SELECT f.id, t.uuid AS transferUuid, f.uuid, f.expires_at AS expiresAt
    FROM files f
  `;

  const page = `
    AND f.expires_at <= ? AND (f.expires_at, f.id) > (?, ?)
    ORDER BY f.expires_at, f.id LIMIT ?
  `;

  const burnable = `
    WHERE f.transfer_id = ? AND f.expires_at > ?
      AND NOT EXISTS (SELECT 1 FROM delivery_claims WHERE file_uuid = f.uuid)
      AND NOT EXISTS (SELECT 1 FROM receipts WHERE file_uuid = f.uuid)
  `;

  return {
    create: db.prepare(`
      INSERT INTO transfers
        (mode, uuid, token_digest, receive_id, created_at, expires_at, delivery_json)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
    `),
    transfer: db.prepare(`
      SELECT delivery_json AS deliveryJson, token_digest AS digest, receive_id AS receiveId,
        manifest_json AS manifestJson,
        created_at AS createdAt, expires_at AS expiresAt
      FROM transfers WHERE mode = ? AND uuid = ?
    `),
    renew: db.prepare(`
      UPDATE transfers SET expires_at = ?
      WHERE mode = ? AND uuid = ? AND token_digest = ? AND receive_id IS ?
        AND expires_at = ? AND expires_at > ?
      RETURNING id
    `),
    manifest: db.prepare(`
      UPDATE transfers SET manifest_json = ?
      WHERE id = ? AND mode = 'secure' AND manifest_json IS NULL
    `),
    groups: db.prepare('SELECT uuid FROM transfers WHERE mode = ?'),
    expiredTransfers: db.prepare(`
      SELECT t.uuid FROM transfers t INDEXED BY idx_transfers_expires_at
      WHERE t.mode = ? AND t.expires_at <= ? AND NOT EXISTS (
        SELECT 1 FROM files f WHERE f.transfer_id = t.id
      )
    `),
    list: db.prepare(select + group),
    activeFiles: db.prepare(select + group + ' AND f.expires_at > ? ORDER BY f.created_at, f.uuid'),
    byUuid: db.prepare(select + group + ' AND f.uuid = ?'),
    byName: db.prepare(select + group + ' AND f.filename = ?'),
    uuidExists: db.prepare(`
      SELECT 1 FROM files WHERE uuid = ? UNION ALL SELECT 1 FROM receipts WHERE file_uuid = ?
    `),
    deliveryGroup: db.prepare(`
      SELECT id, receive_id AS receiveId FROM transfers WHERE mode = ? AND uuid = ?
        AND expires_at > ?
    `),
    rotate: db.prepare('UPDATE transfers SET delivery_json = ?, token_digest = ? WHERE id = ?'),
    receiptList: db.prepare(`
      SELECT r.file_uuid AS uuid, r.saved_at AS savedAt, r.burned
      FROM receipts r JOIN transfers t ON t.id = r.transfer_id
      WHERE t.mode = ? AND t.uuid = ? ORDER BY r.saved_at
    `),
    setFileBurn: db.prepare(`
      UPDATE files AS f SET burn = ? ${burnable} AND f.uuid = ? AND f.burn != ?
    `),
    // Start the join with the requested UUIDs so small edits never scan the whole transfer.
    eligible: db.prepare(`
      SELECT count(*) AS total, json_group_array(f.id) FILTER (WHERE f.burn != ?) AS ids
      FROM json_each(?) AS selected CROSS JOIN files f ON f.uuid = selected.value
      ${burnable}
    `),
    setBurn: db.prepare('UPDATE files SET burn = ? WHERE id IN (SELECT value FROM json_each(?))'),
    deliveryFile: db.prepare(`
      SELECT burn FROM files WHERE transfer_id = ? AND uuid = ? AND expires_at > ?
    `),
    consume: db.prepare(`
      DELETE FROM files WHERE transfer_id = ? AND uuid = ?
      RETURNING size_bytes AS size, thumbnail_bytes + thumbnail_large_bytes AS previewBytes
    `),
    activeClaims: db.prepare(`
      SELECT count(*) AS n FROM delivery_claims
      WHERE file_uuid = ? AND stage IN ('streaming', 'sent')
    `),
    claim: db.prepare(`
      INSERT INTO delivery_claims (file_uuid, digest, stage)
      VALUES (?, ?, 'streaming')
    `),
    advance: db.prepare(`
      UPDATE delivery_claims SET stage = ?
      WHERE file_uuid = ? AND digest = ? AND stage = ?
    `),
    release: db.prepare(`
      DELETE FROM delivery_claims WHERE file_uuid = ? AND digest = ? AND stage = ?
    `),
    completed: db.prepare(`
      SELECT 1 FROM delivery_claims
      WHERE file_uuid = ? AND digest = ? AND stage IN ('sent', 'confirmed')
    `),
    replay: db.prepare(`
      SELECT burned FROM receipts WHERE transfer_id = ? AND file_uuid = ? AND digest = ?
    `),
    confirm: db.prepare(`
      INSERT INTO receipts (transfer_id, file_uuid, digest, saved_at, burned)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
    `),
    expired: db.prepare(expired + ' INDEXED BY idx_files_expires_at' + transfer + page),
    expiredInTransfer: db.prepare(expired + group + page),
    save: db.prepare(`
      INSERT INTO files (
        transfer_id, uuid, filename, size_bytes, thumbnail_bytes,
        thumbnail_large_bytes, created_at, expires_at, burn
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    deleteFile: db.prepare('DELETE FROM files WHERE transfer_id = ? AND id = ?'),
    remove: db.prepare('DELETE FROM files WHERE id = ?'),
    clear: db.prepare('DELETE FROM transfers WHERE mode = ? AND uuid = ?'),
  };
}

function commit(mode: TransferMode, change: Renewal, mutation?: Mutation) {

  const { uuid, digest, receiveId, previous, expiresAt } = change;

  // Include time spent waiting for the worker and SQLite's writer lock.
  const now = change.now + Math.floor(performance.now() - change.submittedAt);

  if (change.receiveExpiresAt !== undefined && now < previous && now >= change.receiveExpiresAt) {
    return 'closed';
  }

  const row = queries.renew.get(expiresAt, mode, uuid, digest, receiveId ?? null, previous, now);

  if (!row) {
    return 'expired';
  }

  if (mutation) {
    const id = row['id'];

    // Deleting a replaced row cascades its claims. A failed insert rolls back both changes.
    const remove =
      'save' in mutation ? mutation.replaceId : 'remove' in mutation ? mutation.remove : undefined;

    if (remove !== undefined && queries.deleteFile.run(id, remove).changes !== 1) {
      throw new Error('SQLite stale file mutation');
    }

    if ('save' in mutation) {
      const file = mutation.save;

      queries.save.run(
        id,
        file.uuid,
        file.filename,
        file.size,
        file.thumbnailBytes,
        file.thumbnailLargeBytes,
        file.createdAt,
        file.expiresAt,
        Number(file.burn),
      );
    } else if ('manifest' in mutation) {
      if (queries.manifest.run(mutation.manifest, id).changes !== 1) {
        throw new Error('SQLite stale manifest mutation');
      }
    }
  }

  return 'committed';
}

// All policy edits, claim transitions and receipt commits run in a single writer transaction.
function deliver(mode: TransferMode, uuid: string, action: DeliveryAction): DeliveryResult {

  const now = Date.now();

  const group = queries.deliveryGroup.get(mode, uuid, now);

  if (!group) {
    return 'conflict';
  }

  const id = group['id'];

  if (action.type === 'rotate') {
    if (group['receiveId'] !== null) {
      return 'conflict';
    }

    queries.rotate.run(JSON.stringify(action.access), action.writerDigest, id);

    return 'ok';
  }

  if (action.type === 'burn') {
    const { fileUuids } = action;

    const enabled = Number(action.enabled);

    // A single change needs no batch. If nothing changed, distinguish a retry from a conflict.
    if (
      fileUuids.length === 1 &&
      queries.setFileBurn.run(enabled, id, now, fileUuids[0], enabled).changes
    ) {
      return 'ok';
    }

    const keys = new Set(fileUuids);

    const selected = queries.eligible.get(enabled, JSON.stringify([...keys]), id, now);

    if (!selected || selected['total'] !== keys.size) {
      return 'conflict';
    }

    return queries.setBurn.run(enabled, selected['ids']).changes ? 'ok' : 'unchanged';
  }

  const { fileUuid, digest } = action;

  if (action.type === 'confirm') {
    const replay = queries.replay.get(id, fileUuid, digest);

    if (replay) {
      return { recorded: false, burned: !!replay['burned'] };
    }
  }

  const row = queries.deliveryFile.get(id, fileUuid, now);

  if (!row) {
    return 'conflict';
  }

  switch (action.type) {
    case 'claim': {
      const active = Number(queries.activeClaims.get(fileUuid)?.['n']);

      if (active >= (row['burn'] ? 1 : 8)) {
        return 'conflict';
      }

      queries.claim.run(fileUuid, digest);

      return 'ok';
    }
    case 'release':
    case 'abort': {
      // Only the server can relinquish an in-flight stream.
      const stage = action.type === 'abort' ? 'streaming' : 'sent';

      return queries.release.run(fileUuid, digest, stage).changes === 1 ? 'ok' : 'conflict';
    }
    case 'finish':
      return queries.advance.run('sent', fileUuid, digest, 'streaming').changes === 1
        ? 'ok'
        : 'conflict';
    case 'confirm': {
      if (!queries.completed.get(fileUuid, digest)) {
        return 'conflict';
      }

      const inserted = queries.confirm.run(id, fileUuid, digest, now, row['burn']);

      if (!inserted.changes) {
        // A repeat save has its own claim. Keep its result for the life of the file.
        queries.advance.run('confirmed', fileUuid, digest, 'sent');

        return { recorded: false, burned: false };
      }

      if (row['burn']) {
        const removed = queries.consume.get(id, fileUuid);

        if (!removed) {
          throw new Error('SQLite stale burn');
        }

        return {
          recorded: true,
          burned: true,
          size: Number(removed['size']),
          previewBytes: Number(removed['previewBytes']),
        };
      }

      queries.release.run(fileUuid, digest, 'sent');

      return { recorded: true, burned: false };
    }
  }
}

function execute(command: Command) {

  switch (command.kind) {
    case 'open':
      return open(command);
    case 'create': {
      const { digest, receiveId, createdAt, expiresAt } = command.record;

      return (
        queries.create.run(
          command.mode,
          command.uuid,
          digest,
          receiveId ?? null,
          createdAt,
          expiresAt,
          command.record.delivery ? JSON.stringify(command.record.delivery) : null,
        ).changes === 1
      );
    }
    case 'delivery':
      return transaction(() => deliver(command.mode, command.uuid, command.action));
    case 'receipts':
      return queries.receiptList.all(command.mode, command.uuid);
    case 'transfer':
      return queries.transfer.get(command.mode, command.uuid);
    case 'commit':
      return transaction(() => commit(command.mode, command.change, command.mutation));
    case 'expiredTransfers':
      return queries.expiredTransfers.all(command.mode, command.now);
    case 'groups':
      return queries.groups.all(command.mode);
    case 'list':
      // Startup reconciliation needs expired rows as well as active files.
      return command.now === undefined
        ? queries.list.all(command.mode, command.uuid)
        : queries.activeFiles.all(command.mode, command.uuid, command.now);
    case 'get':
      return queries.byUuid.get(command.mode, command.uuid, command.fileUuid);
    case 'byName':
      return queries.byName.get(command.mode, command.uuid, command.filename);
    case 'uuidExists':
      return !!queries.uuidExists.get(command.fileUuid, command.fileUuid);
    case 'expired': {
      const { mode, uuid, now, after, id, limit } = command;

      return uuid === undefined
        ? queries.expired.all(mode, now, after, id, limit)
        : queries.expiredInTransfer.all(mode, uuid, now, after, id, limit);
    }
    case 'remove':
      queries.remove.run(command.id);
      return;
    case 'clear':
      queries.clear.run(command.mode, command.uuid);
      return;
    case 'close':
      db.close();
      return;
  }
}

parentPort?.on('message', (command: Command) => {

  try {

    parentPort?.postMessage({ value: execute(command) });

  } catch (error) {

    // Native errors can contain paths or SQL. Only return the primary SQLite result code.
    const failure =
      error instanceof Error && 'errcode' in error
        ? `SQLite error ${Number(error.errcode) & 255}`
        : error instanceof Error && error.message.startsWith('SQLite ')
          ? error.message
          : 'SQLite operation failed';

    parentPort?.postMessage({ failure });
  }
});
