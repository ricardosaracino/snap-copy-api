import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { lstat, readdir, rename, rm, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  directoryExists,
  forEachConcurrent,
  ignoreMissing,
  removeDirectory,
  requireDirectory,
} from '../common/file-system.js';
import { decodeStorageName, groupId } from '../common/storage-name.js';
import { type AccessRecord, createTransfer, readAccess } from '../common/transfer-access.js';
import { CLEANUP_BATCH_SIZE } from '../common/upload-cleanup.js';
import { TransferTooLargeException } from '../common/upload-errors.js';
import { retentionStartMs } from '../common/upload-retention.js';
import type { StagedUpload } from './staged-upload.js';
import type { TransferLimits } from './transfer-limits.js';
import { paths, type TransferPaths } from './transfer-paths.js';

export const TRANSFER_CONCURRENCY = 4;

export interface Transfer extends TransferPaths, AccessRecord {
  accessBytes: number;
  manifestReservation: number;
  bytes: number;
  count: number;
  pending: Map<StagedUpload, string>;
  removedPath?: string;
}

// Count file lengths, including unrecognized files, without traversing links.
async function measureTree(
  root: string,
  skip: (path: string) => boolean = () => false,
  batchSize = CLEANUP_BATCH_SIZE / TRANSFER_CONCURRENCY,
) {

  let bytes = 0;
  let count = 0;

  const pending = [root];

  while (pending.length) {
    await Promise.all(
      pending.splice(-batchSize).map(async (path) => {

        if (skip(path)) {
          return;
        }

        const info = await lstat(path).catch(ignoreMissing);

        if (!info || info.isSymbolicLink()) {
          return;
        }

        if (info.isDirectory()) {
          for (const name of (await readdir(path).catch(ignoreMissing)) ?? []) {
            pending.push(join(path, name));
          }
        } else if (info.isFile()) {
          bytes += info.size;
          count++;
        }
      }),
    );
  }

  return { bytes, count };
}

export class TransferStorage {

  private readonly logger = new Logger(TransferStorage.name);

  readonly transfers = new Map<string, Transfer>();

  private readonly discarded = new Map<string, { bytes: number; directory: boolean }>();

  private unownedBytes = 0;

  constructor(
    readonly root: string,
    readonly limits: TransferLimits,
    readonly manifestBytes = 0,
  ) {
  }

  get budget() {

    return this.limits.budget;
  }

  get retention() {

    return this.limits.retention;
  }

  async restoreAll() {

    const incoming = join(this.root, '.incoming');

    if (await directoryExists(incoming)) {
      for (const entry of await readdir(incoming, { withFileTypes: true })) {
        if (entry.isFile() || entry.isDirectory()) {
          await this.discard(join(incoming, entry.name), undefined, entry.isDirectory());
        }
      }
    }

    const entries = await readdir(this.root, { withFileTypes: true }).catch(ignoreMissing);

    await forEachConcurrent(
      entries ?? [],
      async (entry) => {

        if (!entry.isDirectory() || entry.isSymbolicLink()) {
          return;
        }

        const abandoned = /^\.(?:creating|removed)-(.+)$/.exec(entry.name);

        if (abandoned && groupId.safeParse(abandoned[1]).success) {
          await this.discard(join(this.root, entry.name), undefined, true);

          return;
        }

        const revoked = entry.name.startsWith('.removed-');

        const uuid = decodeStorageName(revoked ? entry.name.slice('.removed-'.length) : entry.name);

        if (!uuid || !groupId.safeParse(uuid).success || uuid !== uuid.toLowerCase()) {
          return;
        }

        if (revoked) {
          const layout = paths(this.root, uuid);

          // A restart can interrupt removal after revocation but before preview cleanup.
          if (!(await directoryExists(layout.directory))) {
            await this.discard(layout.thumbs, undefined, true);
            await this.discard(join(this.root, entry.name), undefined, true);
          }

          return;
        }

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
  }

  private async restore(uuid: string) {

    const layout = paths(this.root, uuid);

    const record = await readAccess(layout.record);

    const now = Date.now();

    if (
      record.expiresAt <= now &&
      retentionStartMs(await lstat(layout.directory)) <= now - this.retention
    ) {
      try {

        const removed = await this.revoke(layout.directory);

        await this.discard(layout.thumbs, undefined, true);
        await this.discard(removed, undefined, true);

        return;

      } catch (error) {

        // If revocation failed, restore the expired group so the sweep can retry it.
        if (!(await directoryExists(layout.directory))) {
          throw error;
        }

        this.logger.error('Unable to revoke expired transfer');
      }
    }

    const { bytes, count, manifestReservation } = await this.measure(layout);

    const accessBytes = (await lstat(layout.record)).size;

    this.limits.acquireTransfer(true);

    this.budget.used += bytes + accessBytes;
    this.budget.reserved += manifestReservation;

    this.register(uuid, layout, record, accessBytes, manifestReservation, bytes, count);
  }

  async recount(transfer: Transfer) {

    await requireDirectory(transfer.directory);

    const { bytes, count, manifestReservation } = await this.measure(transfer);

    this.budget.used += bytes - transfer.bytes;
    this.budget.reserved += manifestReservation - transfer.manifestReservation;

    transfer.manifestReservation = manifestReservation;
    transfer.bytes = bytes;
    transfer.count = count;
  }

  private async measure(layout: TransferPaths) {

    const originals = await measureTree(
      layout.directory,
      (path) => path === layout.record || path === layout.manifest,
    );

    const manifest = await lstat(layout.manifest).catch(ignoreMissing);

    const previews = (await directoryExists(layout.thumbs))
      ? (await measureTree(layout.thumbs)).bytes
      : 0;

    return {
      bytes: originals.bytes + previews + (manifest?.isFile() ? manifest.size : 0),
      manifestReservation: manifest ? 0 : this.manifestBytes,
      count: originals.count,
    };
  }

  // Only scan outside registered groups when no upload is streaming into staging.
  async recountUnowned() {

    if (!(await directoryExists(this.root))) {
      return;
    }

    const owned = new Set(this.discarded.keys());

    for (const transfer of this.transfers.values()) {
      owned.add(transfer.removedPath ?? transfer.directory);
      owned.add(transfer.thumbs);
    }

    const { bytes } = await measureTree(this.root, (path) => owned.has(path), CLEANUP_BATCH_SIZE);

    this.budget.used += bytes - this.unownedBytes;

    this.unownedBytes = bytes;
  }

  private register(
    uuid: string,
    layout: TransferPaths,
    record: AccessRecord,
    accessBytes: number,
    manifestReservation: number,
    bytes = 0,
    count = 0,
  ) {

    this.transfers.set(uuid, {
      ...layout,
      ...record,
      accessBytes,
      manifestReservation,
      bytes,
      count,
      pending: new Map(),
    });
  }

  async create(uuid: string) {

    const layout = paths(this.root, uuid);

    if (
      this.transfers.has(uuid) ||
      this.discarded.has(layout.thumbs) ||
      this.discarded.has(this.revokedPath(layout.directory))
    ) {
      throw new ConflictException();
    }

    if (this.manifestBytes > this.limits.transferBytes) {
      throw new TransferTooLargeException();
    }

    this.limits.acquireTransfer();

    try {

      const { record, response, accessBytes } = await createTransfer(this, layout.directory);

      this.register(uuid, layout, record, accessBytes, this.manifestBytes);

      return response;

    } catch (error) {

      this.limits.releaseTransfer();

      throw error;
    }
  }

  async discardStage(transfer: Transfer, stage: StagedUpload) {

    if (transfer.pending.delete(stage)) {
      await this.discard(stage.path, stage.size);
    }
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

      const { bytes } = await measureTree(path);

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
  }

  async remove(uuid: string, transfer: Transfer) {

    for (const stage of transfer.pending.keys()) {
      stage.controller.abort();
    }

    await Promise.allSettled(Array.from(transfer.pending.keys(), (stage) => stage.finished));

    if (transfer.removedPath) {
      await requireDirectory(this.root);
    } else {
      transfer.removedPath = await this.revoke(transfer.directory);
    }

    await this.removeDirectories(transfer.thumbs, transfer.removedPath);

    this.transfers.delete(uuid);

    this.budget.used -= transfer.bytes + transfer.accessBytes;
    this.budget.reserved -= transfer.manifestReservation;

    this.limits.releaseTransfer();
  }

  private async removeDirectories(thumbs: string, removed: string) {

    await removeDirectory(thumbs);

    await rm(removed, { recursive: true, force: true });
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
