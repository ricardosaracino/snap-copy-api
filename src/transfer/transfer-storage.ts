import {
  ConflictException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  directoryExists,
  ensureDirectory,
  fileSystemCode,
  fileSystemError,
  forEachConcurrent,
  ignoreMissing,
  PRIVATE_DIRECTORY_MODE,
  removeDirectory,
  requireDirectory,
  writeNewFile,
} from '../common/file-system.js';
import { fileUuidSchema } from '../common/storage-name.js';
import { walkStorage } from '../common/storage-tree.js';
import { type AccessRecord, createGrant } from '../common/transfer-access.js';
import { CLEANUP_BATCH_SIZE } from '../common/upload-cleanup.js';
import { TransferTooLargeException } from '../common/upload-errors.js';
import { issueDelivery } from './delivery.js';
import type { FileMetadataStore, FileRecord } from './file-metadata.store.js';
import type { StagedUpload } from './staged-upload.js';
import type { TransferLimits } from './transfer-limits.js';
import {
  filePaths,
  paths,
  previewDirectory,
  stagingDirectory,
  type TransferPaths,
} from './transfer-paths.js';
import type { EventKind, TransferMode } from './transfer-routes.js';

export const TRANSFER_CONCURRENCY = 4;

const MAX_UUID_ATTEMPTS = 5;

const SCAN_BATCH_SIZE = CLEANUP_BATCH_SIZE / TRANSFER_CONCURRENCY;

export interface EventAccess {
  kind: EventKind;
  id: string;
  epoch: string;
  revision: number;
  expiresAt: number;

  writable(): boolean;
}

export interface ReceiveAccess extends EventAccess {
  kind: 'receive';

  changed(): void;

  close(): void;
}

export interface Transfer extends TransferPaths, AccessRecord {
  uuid: string;
  receive?: ReceiveAccess;
  manifestReservation: number;
  bytes: number;
  count: number;
  pending: Map<StagedUpload, string>;
  removedPath?: string;
}

// A stopped Reverse Copy transfer can be removed once no upload is still publishing.
export function canRemoveTransfer(transfer: Transfer) {

  if (transfer.removedPath) {
    return true;
  }

  return Boolean(
    transfer.receiveId &&
    !transfer.count &&
    !transfer.pending.size &&
    !transfer.receive?.writable(),
  );
}

async function cancelStages(stages: Iterable<StagedUpload>) {

  const writes = Array.from(stages, (stage) => {

    stage.controller.abort();

    return stage.finished;
  });

  // An aborted pipeline can still be closing its file handle.
  await Promise.allSettled(writes);
}

// Count file lengths, including unrecognized files, without traversing links.
async function treeBytes(
  root: string,
  skip?: (path: string) => boolean,
  batchSize = SCAN_BATCH_SIZE,
) {

  let bytes = 0;

  await walkStorage(root, {
    batchSize,
    skip,
    visit(_path, info) {

      if (info.isFile()) {
        bytes += info.size;
      }
    },
  });

  return bytes;
}

export class TransferStorage {

  private readonly logger = new Logger(TransferStorage.name);

  readonly transfers = new Map<string, Transfer>();

  private readonly discarded = new Map<string, { bytes: number; directory: boolean }>();

  private readonly pendingRemovals = new Map<string, TransferPaths>();

  private unownedBytes = 0;

  // Startup discovers any paths outside the index. Normal sweeps never list clean roots.
  hasUnowned = true;

  constructor(
    readonly metadata: FileMetadataStore,
    readonly mode: TransferMode,
    readonly root: string,
    readonly limits: TransferLimits,
    readonly manifestBytes = 0,
  ) {
  }

  get budget(): TransferLimits['budget'] {

    return this.limits.budget;
  }

  get retention() {

    return this.limits.retention;
  }

  async restoreAll() {

    const incoming = join(this.root, stagingDirectory);

    if (await directoryExists(incoming)) {
      await forEachConcurrent(
        await readdir(incoming, { withFileTypes: true }),
        async (entry) => {

          if (entry.isFile() || entry.isDirectory()) {
            await this.discard(join(incoming, entry.name), undefined, entry.isDirectory());
          }
        },
        TRANSFER_CONCURRENCY,
      );
    }

    const groups = await this.metadata.groups(this.mode);

    await forEachConcurrent(
      groups,
      async (uuid) => {

        try {

          await this.restore(uuid);

        } catch (error) {

          if (!(error instanceof NotFoundException)) {
            throw error;
          }

          this.logger.warn('Skipping an invalid or linked transfer');
        }
      },
      TRANSFER_CONCURRENCY,
    );

    await this.finishRemovals();
  }

  private async discardRevoked(uuid: string, layout: TransferPaths) {

    await this.discard(layout.thumbs, undefined, true);

    await this.discard(this.revokedPath(layout.directory), undefined, true);

    this.pendingRemovals.set(uuid, layout);
  }

  private async finishRemovals() {

    // Keep the metadata and reserve the transfer UUID until both directory removals succeed.
    for (const [uuid, layout] of this.pendingRemovals) {
      if (
        !this.discarded.has(layout.thumbs) &&
        !this.discarded.has(this.revokedPath(layout.directory))
      ) {
        await this.metadata.clear(this.mode, uuid);
        this.pendingRemovals.delete(uuid);
      }
    }
  }

  private async restore(uuid: string) {

    const layout = paths(this.root, uuid);

    // A restart can interrupt deletion between directory revocation and the database delete.
    if (!(await directoryExists(layout.directory))) {
      await this.discardRevoked(uuid, layout);

      return;
    }

    const record = await this.metadata.transfer(this.mode, uuid);

    const files = await this.metadata.files(this.mode, uuid);

    const now = Date.now();

    const expired = record.expiresAt <= now && files.every((file) => file.expiresAt <= now);

    const usage = expired ? undefined : await this.measure(layout, record.manifestJson, files);

    if (!usage || (record.receiveId && !usage.count)) {
      try {

        await this.revoke(layout.directory);
        await this.discardRevoked(uuid, layout);

        return;

      } catch (error) {

        // If revocation failed, restore the group so the sweep can retry it.
        if (!(await directoryExists(layout.directory))) {
          throw error;
        }

        this.logger.error('Unable to revoke inactive transfer');
      }
    }

    const restored = usage ?? (await this.measure(layout, record.manifestJson, files));

    this.limits.acquireTransfer(true);

    this.budget.used += restored.bytes;
    this.budget.reserved += restored.manifestReservation;

    this.register(uuid, layout, record, restored);
  }

  async recount(transfer: Transfer) {

    await requireDirectory(transfer.directory);

    const { bytes, count, manifestReservation } = await this.measure(
      transfer,
      transfer.manifestJson,
    );

    this.budget.used += bytes - transfer.bytes;
    this.budget.reserved += manifestReservation - transfer.manifestReservation;

    transfer.manifestReservation = manifestReservation;
    transfer.bytes = bytes;
    transfer.count = count;
  }

  private async measure(layout: TransferPaths, manifest: string | null, files?: FileRecord[]) {

    let bytes = manifest === null ? 0 : Buffer.byteLength(manifest);
    let count = 0;

    const manifestReservation = manifest === null ? this.manifestBytes : 0;

    const missing = new Map(files?.map((file) => [file.uuid, file]));

    const indexed = new Set(missing.keys());

    const orphans: string[] = [];

    const stalePreviews: string[] = [];

    await walkStorage(layout.directory, {
      batchSize: SCAN_BATCH_SIZE,
      skip: (path) => this.discarded.has(path),
      visit: (path, info) => {

        if (!info.isFile()) {
          return;
        }

        if (files && dirname(path) === layout.directory) {
          const id = basename(path);

          const row = missing.get(id);

          if (!row && fileUuidSchema.safeParse(id).success) {
            // A crash can leave a published or replaced UUID without a row.
            orphans.push(path);

            return;
          }

          missing.delete(id);

          if (row?.size !== info.size) {
            this.logger.warn('Untracked or mismatched original in transfer storage');
          }
        }

        bytes += info.size;

        count++;
      },
    });

    // Discard charges failed removals separately until a retry succeeds.
    for (const path of orphans) {
      await this.discard(path);
    }

    for (const file of missing.values()) {
      await removeDirectory(join(layout.thumbs, file.uuid));
      await this.metadata.remove(file.id);
    }

    const skipPreview = (path: string) => {

      if (files && dirname(path) === layout.thumbs) {
        const id = basename(path);

        if (!indexed.has(id) && fileUuidSchema.safeParse(id).success) {
          stalePreviews.push(path);

          return true;
        }
      }

      return this.discarded.has(path);
    };

    const previews = (await directoryExists(layout.thumbs))
      ? await treeBytes(layout.thumbs, skipPreview)
      : 0;

    for (const folder of stalePreviews) {
      await this.discard(folder, undefined, true);
    }

    return { bytes: bytes + previews, manifestReservation, count };
  }

  // Skip the same managed paths during accounting and sweeping, including pending retries.
  ownedPaths() {

    const owned = new Set(this.discarded.keys());

    for (const transfer of this.transfers.values()) {
      owned.add(transfer.removedPath ?? transfer.directory);
      owned.add(transfer.thumbs);

      for (const stage of transfer.pending.keys()) {
        owned.add(stage.path);
      }
    }

    return owned;
  }

  // Only scan outside registered groups when no upload is streaming into staging.
  async recountUnowned() {

    const owned = this.ownedPaths();

    const incoming = join(this.root, stagingDirectory);

    const thumbs = join(this.root, previewDirectory);

    let found = false;

    const skip = (path: string) => {

      if (owned.has(path)) {
        return true;
      }

      if (path !== incoming && path !== thumbs) {
        found = true;
      }

      return false;
    };

    const bytes = (await directoryExists(this.root))
      ? await treeBytes(this.root, skip, CLEANUP_BATCH_SIZE)
      : 0;

    this.hasUnowned = found;

    this.budget.used += bytes - this.unownedBytes;

    this.unownedBytes = bytes;
  }

  private register(
    uuid: string,
    layout: TransferPaths,
    record: AccessRecord,
    usage: Pick<Transfer, 'manifestReservation' | 'bytes' | 'count'>,
    receive?: ReceiveAccess,
  ) {

    this.transfers.set(uuid, {
      uuid,
      ...layout,
      ...record,
      ...usage,
      receive,
      pending: new Map(),
    });
  }

  async create(uuid: string, receive?: ReceiveAccess) {

    const layout = paths(this.root, uuid);

    if (this.transfers.has(uuid) || this.pendingRemovals.has(uuid)) {
      throw new ConflictException();
    }

    if (this.manifestBytes > this.limits.transferBytes) {
      throw new TransferTooLargeException();
    }

    const { token, digest } = createGrant();

    this.limits.acquireTransfer();

    try {

      const credentials = receive ? undefined : issueDelivery();

      await ensureDirectory(this.root);
      this.budget.reserve(0, this.manifestBytes);

      try {

        await mkdir(layout.directory, { mode: PRIVATE_DIRECTORY_MODE });

      } catch (error) {

        this.budget.reserved -= this.manifestBytes;

        if (fileSystemCode(error) === 'EEXIST') {
          throw new ConflictException();
        }

        throw error;
      }

      const createdAt = Date.now();

      const record = {
        delivery: credentials?.access,
        digest,
        createdAt,
        expiresAt: createdAt + this.retention,
        receiveId: receive?.id,
        manifestJson: null,
      };

      try {

        await this.metadata.create(this.mode, uuid, record);

      } catch (error) {

        this.budget.reserved -= this.manifestBytes;
        await rmdir(layout.directory).catch(ignoreMissing);

        throw error;
      }

      const usage = { manifestReservation: this.manifestBytes, bytes: 0, count: 0 };

      this.register(uuid, layout, record, usage, receive);

      return {
        expiresAt: new Date(record.expiresAt).toISOString(),
        writeToken: token,
        ...credentials?.grant,
      };

    } catch (error) {

      this.limits.releaseTransfer();

      throw error;
    }
  }

  // Reserve both destinations before rename. Never reclaim an unrelated disk entry on failure.
  async reservePublication(transfer: Transfer, hasPreview: boolean) {

    if (hasPreview) {
      await ensureDirectory(transfer.thumbs);
    }

    for (let attempt = 0; attempt < MAX_UUID_ATTEMPTS; attempt++) {
      const uuid = randomUUID();

      if (!(await this.metadata.claimFileUuid(uuid))) {
        continue;
      }

      const { path, folder } = filePaths(transfer, uuid);

      let reserved = false;

      try {

        if (
          !hasPreview &&
          (await directoryExists(transfer.thumbs)) &&
          (await lstat(folder).catch(ignoreMissing))
        ) {
          this.metadata.releaseFileUuid(uuid);

          continue;
        }

        await writeNewFile(path, Buffer.alloc(0));
        reserved = true;

        if (hasPreview) {
          await mkdir(folder, { mode: PRIVATE_DIRECTORY_MODE });
        }

        return { uuid, path, folder };

      } catch (error) {

        this.metadata.releaseFileUuid(uuid);

        if (reserved) {
          await this.discardFile(path, 0);
        }

        if (fileSystemCode(error) !== 'EEXIST') {
          fileSystemError(error);
        }
      }
    }

    throw new ServiceUnavailableException('Unable to allocate a file UUID');
  }

  // Replacements and burns have already removed the old UUID from the index.
  async discardPublication(
    transfer: Transfer,
    file: { path: string; folder: string; size?: number; previewBytes?: number },
  ) {

    const { path, folder, size, previewBytes } = file;

    transfer.bytes -= (size ?? 0) + (previewBytes ?? 0);

    if (previewBytes !== undefined) {
      await this.discardFile(folder, previewBytes, true);
    }

    if (size !== undefined) {
      await this.discardFile(path, size);
    }
  }

  async discardFile(path: string, size: number, directory = false) {

    try {

      await this.discard(path, size, directory);

    } catch {

      // The shared budget still charges discarded bytes until the next successful retry.
      this.logger.error('Unable to remove discarded file');
    }
  }

  async discardStages(transfer: Transfer, stages: StagedUpload[]) {

    const pending = stages.filter((stage) => transfer.pending.has(stage));

    if (!pending.length) {
      return;
    }

    await cancelStages(pending);

    await Promise.all(
      pending.map(async (stage) => {

        transfer.pending.delete(stage);

        if (stage.ownsFile) {
          await this.discard(stage.path, stage.size);

          return;
        }

        // The meter may have charged bytes while the exclusive open was still pending.
        this.budget.used -= stage.size;
      }),
    );
  }

  // At startup, abandoned entries have no reservation yet. Charge only what survives removal.
  async discard(path: string, reserved?: number, directory = false) {

    try {

      if (directory) {
        await removeDirectory(path);
      } else if (await directoryExists(dirname(path))) {
        await unlink(path).catch(ignoreMissing);
      }

      this.discarded.delete(path);
      this.budget.used -= reserved ?? 0;

    } catch (error) {

      if (reserved !== undefined) {
        this.discarded.set(path, { bytes: reserved, directory });

        throw error;
      }

      await requireDirectory(dirname(path));

      const bytes = await treeBytes(path);

      this.discarded.set(path, { bytes, directory });
      this.budget.used += bytes;
      this.logger.error('Unable to remove abandoned transfer data');
    }
  }

  async retryDiscards() {

    for (const [path, { bytes, directory }] of this.discarded) {
      try {

        await this.discard(path, bytes, directory);

      } catch {

        this.logger.error('Unable to remove discarded upload');
      }
    }

    await this.finishRemovals();
  }

  async remove(transfer: Transfer) {

    const { uuid } = transfer;

    await cancelStages(transfer.pending.keys());

    if (transfer.removedPath) {
      await requireDirectory(this.root);
    } else {
      transfer.removedPath = await this.revoke(transfer.directory);
      // The UUID loses access at rename, even if deleting previews needs a later retry.
      transfer.receive?.close();
    }

    await removeDirectory(transfer.thumbs);

    await removeDirectory(transfer.removedPath);

    await this.metadata.clear(this.mode, uuid);

    this.transfers.delete(uuid);

    this.budget.used -= transfer.bytes;
    this.budget.reserved -= transfer.manifestReservation;

    this.limits.releaseTransfer();
  }

  private revokedPath(directory: string) {

    return join(this.root, '.removed-' + basename(directory));
  }

  private async revoke(directory: string): Promise<string> {

    await requireDirectory(directory);

    const removed = this.revokedPath(directory);

    await rename(directory, removed);

    return removed;
  }
}
