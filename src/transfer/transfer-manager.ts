import {
  BadRequestException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, readdir, rename, unlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import { fileResponse } from '../common/file-list.js';
import type { FileResponse } from '../common/file.dto.js';
import {
  directoryExists,
  ensureDirectory,
  fileSystemError,
  forEachConcurrent,
  isRealPath,
  listedFile,
  PRIVATE_FILE_MODE,
  readDirectory,
  regularFile,
  removeDirectory,
  requireFile,
} from '../common/file-system.js';
import { OperationQueue } from '../common/operation-queue.js';
import { previewNames, thumbnailUrls } from '../common/preview-paths.js';
import { decodeStorageName, displayFilename, requireGroupId } from '../common/storage-name.js';
import { checkExpiry, readAccess, renewAccess, requireSender } from '../common/transfer-access.js';
import { CLEANUP_BATCH_SIZE, cleanupUploads, removeUpload } from '../common/upload-cleanup.js';
import {
  FileCountExceededException,
  FileTooLargeException,
  StorageFullException,
  TransferTooLargeException,
} from '../common/upload-errors.js';
import { checkFileExpiry, fileExpiryMs } from '../common/upload-retention.js';
import type { ThumbnailService } from '../thumbnail/thumbnail.service.js';
import { StagedUpload } from './staged-upload.js';
import type { UploadLimit } from './transfer-limits.js';
import { type FileRules, TransferReader } from './transfer-reader.js';
import {
  type ReceiveAccess,
  type Transfer,
  TRANSFER_CONCURRENCY,
  TransferStorage,
} from './transfer-storage.js';

type UploadPart = 'original' | 'preview';

type UploadName = Pick<FileResponse, 'slug' | 'filename'>;

export type StorePart = (filename: string, part: UploadPart, stream: Readable) => Promise<void>;

type ReceiveUpload = (
  store: StorePart,
  limit: UploadLimit,
  acceptsPreview: boolean,
) => Promise<void>;

type TransferAction<T> = (transfer: Transfer, uuid: string) => Promise<T>;

interface TransferOptions extends FileRules {
  fileLimit: number;
  encode: (filename: string) => string;
}

export class TransferManager {

  readonly reader: TransferReader;

  private readonly fileLimit: UploadLimit;

  private readonly partLimit: UploadLimit;

  private readonly acceptsPreview: boolean;

  private readonly operations = new OperationQueue();

  private readonly logger = new Logger(TransferManager.name);

  private readonly pendingCleanup = new Set<string>();

  private readonly pendingManifests = new Set<string>();

  private writers = 0;

  constructor(
    readonly storage: TransferStorage,
    private readonly options: TransferOptions,
  ) {

    this.reader = new TransferReader(this, options);
    this.acceptsPreview = options.mode === 'secure';

    const transferLimit: UploadLimit = {
      bytes: storage.limits.transferBytes,
      exception: TransferTooLargeException,
    };

    this.fileLimit =
      options.fileLimit <= transferLimit.bytes
        ? { bytes: options.fileLimit, exception: FileTooLargeException }
        : transferLimit;

    // Secure previews have no separate size cap. Multer applies one limit across all parts.
    this.partLimit = this.acceptsPreview ? transferLimit : this.fileLimit;
  }

  create(rawUuid: string, receive?: ReceiveAccess) {

    const uuid = requireGroupId(rawUuid);

    return this.operations.run(uuid, () => this.storage.create(uuid, receive));
  }

  async check(rawUuid: string): Promise<void> {

    const uuid = requireGroupId(rawUuid);

    await this.operations.run(uuid, () => this.active(uuid));
  }

  deadline(rawUuid: string) {

    const transfer = this.storage.transfers.get(rawUuid.toLowerCase());

    if (!transfer || transfer.removedPath) {
      return undefined;
    }

    return new Date(transfer.expiresAt).toISOString();
  }

  private async active(uuid: string, authorization?: string) {

    const transfer = this.storage.transfers.get(uuid);

    if (!transfer || transfer.removedPath) {
      throw new NotFoundException('File not found');
    }

    checkExpiry(transfer);

    const record = await readAccess(transfer.record, transfer);

    checkExpiry(record);

    if (authorization !== undefined) {
      requireSender(record, authorization);
      this.checkReceiveAccess(transfer);
      await this.refreshUsageAfterCleanup(uuid, transfer);
    }

    return transfer;
  }

  private checkReceiveAccess(transfer: Transfer) {

    // On restart the receive marker survives, but the right to write does not.
    if (transfer.receiveId && !transfer.receive?.writable()) {
      throw new UnauthorizedException();
    }
  }

  // A writer or receive status check can run before the sweep's final recount.
  private async refreshUsageAfterCleanup(uuid: string, transfer: Transfer) {

    if (this.pendingCleanup.has(uuid)) {
      const { count, bytes } = transfer;

      await this.storage.recount(transfer);
      this.pendingCleanup.delete(uuid);

      if (transfer.count !== count || transfer.bytes !== bytes) {
        transfer.receive?.changed();
      }
    }
  }

  run<T>(rawUuid: string, authorization: string | undefined, action: TransferAction<T>) {

    return this.runActive(requireGroupId(rawUuid), authorization, action);
  }

  // Authenticate receive operations under the same lock as publication, without renewing access.
  runReceive<T>(
    rawUuid: string,
    authorization: string | undefined,
    action: (transfer: Transfer, access: ReceiveAccess) => T | Promise<T>,
  ) {

    return this.run(rawUuid, undefined, async (transfer, uuid) => {

      const { receive } = transfer;

      if (!receive?.writable()) {
        throw new NotFoundException();
      }

      requireSender(transfer, authorization);

      if (this.pendingCleanup.has(uuid)) {
        await this.refreshUsageAfterCleanup(uuid, transfer);

        if (!receive.writable()) {
          throw new NotFoundException();
        }
      }

      return action(transfer, receive);
    });
  }

  private runActive<T>(uuid: string, authorization: string | undefined, action: TransferAction<T>) {

    return this.operations.run(uuid, async () => {

      const transfer = await this.active(uuid, authorization);

      const result = await action(transfer, uuid);

      if (transfer.removedPath) {
        return result;
      }

      try {

        // A listing or download may have crossed the deadline during filesystem work.
        checkExpiry(transfer);

        if (authorization !== undefined) {
          await renewAccess(transfer, this.storage);
        }

        return result;

      } catch (error) {

        // The HTTP adapter has not yet taken ownership of an opened download.
        if (
          result &&
          typeof result === 'object' &&
          'stream' in result &&
          result.stream instanceof Readable
        ) {
          result.stream.destroy();
        }

        throw error;
      }
    });
  }

  async publishManifest(transfer: Transfer, bytes: Buffer) {

    await this.ensureCapacity(transfer, bytes.length);

    await ensureDirectory(transfer.staging);

    const temporary = join(transfer.staging, randomUUID());

    // The entire validated manifest is in memory. Convert its reservation to a staged write
    // under the transfer lock, without making the space available to other uploads.
    this.storage.budget.reserve(bytes.length, -transfer.manifestReservation);

    this.pendingManifests.add(temporary);

    try {

      await writeFile(temporary, bytes, { flag: 'wx', mode: PRIVATE_FILE_MODE });
      checkExpiry(transfer);
      this.checkReceiveAccess(transfer);
      await rename(temporary, transfer.manifest);

    } catch (error) {

      this.storage.budget.reserved += transfer.manifestReservation;
      await this.storage.discard(temporary, bytes.length);

      throw error;

    } finally {

      this.pendingManifests.delete(temporary);
    }

    transfer.manifestReservation = 0;
    transfer.bytes += bytes.length;

    transfer.receive?.changed();
  }

  async upload(
    rawUuid: string,
    authorization: string | undefined,
    receive: ReceiveUpload,
    thumbnails?: ThumbnailService,
  ) {

    const uuid = requireGroupId(rawUuid);

    const sender = authorization ?? '';

    const transfer = await this.operations.run(uuid, async () => {

      const current = await this.active(uuid, sender);

      this.storage.limits.acquireUpload();

      try {

        // Staging consumes the shared budget before publication checks the transfer limits.
        if (current.count && this.storage.budget.available < this.partLimit.bytes) {
          await this.reclaimExpired(current);
        }

        await ensureDirectory(current.staging);

      } catch (error) {

        this.storage.limits.releaseUpload();

        throw error;
      }

      this.writers++;

      return current;
    });

    const parts: Partial<Record<UploadPart, StagedUpload>> = {};

    // The original and optional preview share one allowance, in either multipart order.
    let remaining = this.storage.limits.transferBytes - this.storage.manifestBytes;

    const reserve = (bytes: number) => {

      if (bytes > remaining) {
        throw new TransferTooLargeException();
      }

      this.storage.budget.reserve(bytes);

      remaining -= bytes;
    };

    let pendingName: UploadName | undefined;

    try {

      const available = Math.max(0, this.storage.budget.available);

      // Streams run in parallel. Only publication needs the transfer lock.
      await receive(
        (originalName, part, source) => {

          if (
            (part === 'preview' && !this.acceptsPreview) ||
            parts[part] ||
            (pendingName && originalName !== pendingName.filename)
          ) {
            throw new BadRequestException('Expected one file and its matching thumbnail');
          }

          pendingName ??= { filename: originalName, slug: this.options.encode(originalName) };

          this.requireCurrentTransfer(uuid, transfer);

          const limit = part === 'preview' ? this.partLimit : this.fileLimit;

          const stage = new StagedUpload(transfer.staging, source, limit, reserve);

          transfer.pending.set(stage, pendingName.slug);

          parts[part] = stage;

          return stage.finished;
        },
        available < this.partLimit.bytes
          ? { bytes: available, exception: StorageFullException }
          : this.partLimit,
        this.acceptsPreview,
      );

      const { original, preview } = parts;

      const name = pendingName;

      if (!original || !name) {
        throw new BadRequestException('Missing file');
      }

      return await this.operations.run(uuid, async () => {

        this.requireCurrentTransfer(uuid, transfer);

        checkExpiry(transfer);

        this.checkReceiveAccess(transfer);

        await original.verify(this.options.minimumBytes);

        await preview?.verify();

        // Empty previews follow the normal staging discard path.
        const saved = await this.save(
          transfer,
          uuid,
          sender,
          name,
          original,
          preview?.size ? preview : undefined,
          thumbnails,
        );

        transfer.receive?.changed();

        await renewAccess(transfer, this.storage);

        return saved;
      });

    } finally {

      try {

        await this.storage.discardStages(transfer, Object.values(parts));

      } finally {

        this.writers--;
        this.storage.limits.releaseUpload();
      }
    }
  }

  private requireCurrentTransfer(uuid: string, transfer: Transfer) {

    if (transfer.removedPath || this.storage.transfers.get(uuid) !== transfer) {
      throw new NotFoundException();
    }
  }

  private async previewBytes(transfer: Transfer, folder: string, originalSize?: number) {

    const exists = await directoryExists(folder);

    const [small, large] = exists
      ? await Promise.all([
          regularFile(join(folder, previewNames.small)),
          regularFile(join(folder, previewNames.large)),
        ])
      : [];

    const bytes = (small?.size ?? 0) + (large?.size ?? 0);

    if (
      (originalSize ?? 0) + bytes > transfer.bytes ||
      (originalSize !== undefined && originalSize < this.options.minimumBytes) ||
      small?.size === 0 ||
      large?.size === 0
    ) {
      // Reconcile unexpected growth or truncation before releasing the old bytes.
      await this.storage.recount(transfer);
    }

    return exists ? bytes : undefined;
  }

  private async save(
    transfer: Transfer,
    uuid: string,
    authorization: string,
    { slug, filename }: UploadName,
    original: StagedUpload,
    preview?: StagedUpload,
    thumbnails?: ThumbnailService,
  ) {

    // Cleanup may have removed the previous file while this upload streamed into staging.
    await this.refreshUsageAfterCleanup(uuid, transfer);

    const path = join(transfer.directory, slug);

    const existing = await regularFile(path);

    if (!existing && transfer.count >= this.storage.limits.files) {
      await this.reclaimExpired(transfer);

      if (transfer.count >= this.storage.limits.files) {
        throw new FileCountExceededException();
      }
    }

    const folder = join(transfer.thumbs, slug);

    const oldBytes = await this.previewBytes(transfer, folder, existing?.size);

    const rendered = await thumbnails?.render(original.path);

    const generated = rendered ? rendered.small.length + rendered.large.length : 0;

    const replaced = (existing?.size ?? 0) + (oldBytes ?? 0);

    const required = original.size + (preview?.size ?? 0) + generated - replaced;

    await this.ensureCapacity(transfer, required + transfer.manifestReservation, slug, generated);

    // Persist the publication time across renames and restarts, excluding time in staging.
    const completed = new Date(Date.now());

    await utimes(original.path, completed, completed).catch(fileSystemError);

    // Use the filesystem's timestamp precision, just as a later listing will.
    const metadata = await lstat(original.path).catch(fileSystemError);

    if (preview) {
      await utimes(preview.path, completed, completed).catch(fileSystemError);
    }

    // A long upload or render must still have valid access before publication.
    await this.active(uuid, authorization);

    // Charge generated previews once. Recount any partial publication on failure.
    this.storage.budget.reserve(generated);

    transfer.bytes += generated;

    try {

      await this.removePreviews(transfer, folder, oldBytes);

      if (preview) {
        await ensureDirectory(folder);
      }

      await this.publish(transfer, original, path, existing?.size ?? 0);

      if (!existing) {
        transfer.count++;
      }

      if (preview) {
        await this.publish(transfer, preview, join(folder, previewNames.small), 0);
      }

      if (rendered && thumbnails) {
        await thumbnails.publish(folder, rendered);
      }

      if (preview || rendered) {
        // Adding a file to an existing group does not refresh the shared .thumbs directory.
        await utimes(dirname(transfer.thumbs), completed, completed);
      }

      return fileResponse(
        {
          slug,
          filename: this.options.mode === 'standard' ? displayFilename(filename) : filename,
          size: metadata.size,
          expiresAt: fileExpiryMs(metadata, this.storage.retention),
        },
        thumbnailUrls(
          this.options.mode,
          uuid,
          slug,
          preview?.size ?? rendered?.small.length,
          rendered?.large.length,
        ),
      );

    } catch (error) {

      try {

        await this.storage.recount(transfer);

      } catch {

        this.pendingCleanup.add(uuid);
      }

      throw error;
    }
  }

  private async publish(transfer: Transfer, stage: StagedUpload, path: string, replaced: number) {

    checkExpiry(transfer);

    this.checkReceiveAccess(transfer);

    await rename(stage.path, path).catch(fileSystemError);

    transfer.bytes += stage.size - replaced;

    this.storage.budget.used -= replaced;

    transfer.pending.delete(stage);
  }

  private async removePreviews(transfer: Transfer, folder: string, bytes: number | undefined) {

    // The transfer lock prevents a missing folder from appearing between inspection and removal.
    if (bytes !== undefined && (await removeDirectory(folder))) {
      this.storage.budget.used -= bytes;
      transfer.bytes -= bytes;
    }
  }

  private async ensureCapacity(
    transfer: Transfer,
    additional: number,
    replacing?: string,
    generated = 0,
  ) {

    const { budget, limits } = this.storage;

    if (transfer.bytes + additional > limits.transferBytes || generated > budget.available) {
      await this.reclaimExpired(transfer, replacing);
    }

    if (transfer.bytes + additional > limits.transferBytes) {
      throw new TransferTooLargeException();
    }
  }

  // The caller holds the transfer lock. Never cancel a pending replacement during expiry.
  private async reclaimExpired(transfer: Transfer, replacing?: string) {

    const now = Date.now();

    const expired: { name: string; size: number }[] = [];

    await forEachConcurrent(
      await readDirectory(transfer.directory),
      async (entry) => {

        if (!entry.isFile() || entry.name === replacing) {
          return;
        }

        const path = join(transfer.directory, entry.name);

        if (path === transfer.record || path === transfer.manifest) {
          return;
        }

        try {

          const file = await listedFile(path);

          if (file && fileExpiryMs(file, this.storage.retention) <= now) {
            expired.push({ name: entry.name, size: file.size });
          }

        } catch {

          this.logger.error('Unable to inspect expired upload');
        }
      },
      CLEANUP_BATCH_SIZE,
    );

    // A damaged preview can require a recount. Keep it separate from other removals.
    for (const { name, size } of expired) {
      try {

        await this.removeOriginal(transfer, name, size);

      } catch {

        // The scheduled sweep retries failed removals. Keep their bytes charged.
        this.logger.error('Unable to reclaim expired upload');
      }
    }
  }

  private async removeOriginal(transfer: Transfer, slug: string, size: number) {

    const folder = join(transfer.thumbs, slug);

    const bytes = await this.previewBytes(transfer, folder, size);

    checkExpiry(transfer);

    await this.removePreviews(transfer, folder, bytes);

    await unlink(join(transfer.directory, slug)).catch(fileSystemError);

    transfer.count--;

    transfer.bytes -= size;

    this.storage.budget.used -= size;

    transfer.receive?.changed();
  }

  delete(rawUuid: string, authorization?: string, slug?: string) {

    const uuid = requireGroupId(rawUuid);

    if (slug !== undefined) {
      this.options.validate(slug);
    }

    return this.runActive(uuid, authorization ?? '', async (transfer) => {

      if (slug === undefined) {
        return this.storage.remove(uuid, transfer);
      }

      const path = join(transfer.directory, slug);

      const existing = await requireFile(path);

      checkFileExpiry(existing, this.storage.retention);

      await this.removeOriginal(transfer, slug, existing.size);

      for (const [stage, pendingName] of transfer.pending) {
        if (pendingName === slug) {
          stage.controller.abort();
        }
      }
    });
  }

  private abandoned(transfer: Transfer) {

    return (
      transfer.receiveId &&
      !transfer.count &&
      !transfer.pending.size &&
      !transfer.receive?.writable()
    );
  }

  async cleanup() {

    if (!(await isRealPath(this.storage.root))) {
      return;
    }

    await this.storage.retryDiscards();

    // Only files already on disk when this sweep starts can be old enough to expire.
    const inFlight = new Set(this.pendingManifests);

    for (const [uuid, transfer] of this.storage.transfers) {
      if (transfer.removedPath || this.abandoned(transfer)) {
        this.pendingCleanup.add(uuid);
      }

      for (const stage of transfer.pending.keys()) {
        inFlight.add(stage.path);
      }
    }

    await cleanupUploads(
      this.storage.root,
      this.storage.retention,
      this.logger,
      async (path, info) => {

        if (!inFlight.has(path)) {
          await this.removeExpired(path, info);
        }
      },
    );

    // Retry revoked transfers and recount each changed group once, including recursive removals.
    await forEachConcurrent(
      [...this.pendingCleanup],
      async (uuid) => {

        try {

          await this.operations.run(uuid, async () => {

            const transfer = this.storage.transfers.get(uuid);

            if (transfer && !transfer.removedPath && !this.abandoned(transfer)) {
              return this.refreshUsageAfterCleanup(uuid, transfer);
            }

            if (transfer) {
              await this.storage.remove(uuid, transfer);
            }

            this.pendingCleanup.delete(uuid);
          });

        } catch {

          this.logger.error('Unable to clean transfer');
        }
      },
      TRANSFER_CONCURRENCY,
    );

    await this.operations.runExclusive(async () => {

      if (!this.writers) {
        await this.storage.recountUnowned();
      }
    });
  }

  private async removeExpired(path: string, info: Stats) {

    const { root, transfers } = this.storage;

    const parts = relative(root, path).split(sep);

    const [group, name] = parts;

    if (parts.length === 1 && (group === '.thumbs' || group === '.incoming')) {
      return this.operations.runExclusive(() => this.removeSharedDirectory(path, info, group));
    }

    const uuid = decodeStorageName(group === '.thumbs' ? name : group);

    if (!uuid) {
      if (await unchanged(path, info)) {
        await removeUpload(path, info);
      }

      return;
    }

    // Creation can claim an orphaned preview folder. Check ownership only under the UUID lock.
    await this.operations.run(uuid, async () => {

      const transfer = transfers.get(uuid);

      if (transfer?.removedPath || !(await unchanged(path, info))) {
        return;
      }

      if (!transfer) {
        return removeUpload(path, info);
      }

      if (path === transfer.directory) {
        if (transfer.expiresAt <= Date.now()) {
          await this.storage.remove(uuid, transfer);
        }

        return;
      }

      this.pendingCleanup.add(uuid);

      await removeUpload(path, info);
    });
  }

  private async removeSharedDirectory(path: string, info: Stats, group: '.thumbs' | '.incoming') {

    if ((group === '.incoming' && this.writers) || !(await unchanged(path, info))) {
      return;
    }

    if (group === '.thumbs' && info.isDirectory()) {
      for (const name of await readdir(path)) {
        const uuid = decodeStorageName(name);

        if (uuid && this.storage.transfers.has(uuid)) {
          this.pendingCleanup.add(uuid);
        }
      }
    }

    await removeUpload(path, info);
  }
}

// A queued upload or sender renewal may have replaced an entry since the sweep inspected it.
async function unchanged(path: string, info: Stats) {

  const current = await lstat(path);

  return (
    !current.isSymbolicLink() &&
    current.dev === info.dev &&
    current.ino === info.ino &&
    current.mtimeMs === info.mtimeMs &&
    current.ctimeMs === info.ctimeMs &&
    (await isRealPath(dirname(path)))
  );
}
