import {
  BadRequestException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { rename, unlink } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import { fileResponse } from '../common/file-list.js';
import {
  checkedFile,
  directoryExists,
  ensureDirectory,
  fileSystemError,
  forEachConcurrent,
  isRealPath,
  regularFile,
  removeDirectory,
  requireDirectory,
} from '../common/file-system.js';
import { OperationQueue } from '../common/operation-queue.js';
import { previewNames, thumbnailUrls } from '../common/preview-paths.js';
import { groupId, requireFileId, requireGroupId } from '../common/storage-name.js';
import { checkExpiry, renewal, requireSender } from '../common/transfer-access.js';
import { cleanupUploads, removeUpload } from '../common/upload-cleanup.js';
import {
  FileCountExceededException,
  FileTooLargeException,
  StorageFullException,
  TransferTooLargeException,
} from '../common/upload-errors.js';
import type { ThumbnailService } from '../thumbnail/thumbnail.service.js';
import type { ExpiredFile, FileRecord, Mutation, SavedFile } from './file-metadata.store.js';
import { StagedUpload } from './staged-upload.js';
import type { UploadLimit } from './transfer-limits.js';
import { filePaths, previewDirectory, stagingDirectory } from './transfer-paths.js';
import { TransferReader } from './transfer-reader.js';
import {
  canRemoveTransfer,
  type ReceiveAccess,
  type Transfer,
  TRANSFER_CONCURRENCY,
  TransferStorage,
} from './transfer-storage.js';

type UploadPart = 'original' | 'preview';

type UploadParts = Partial<Record<UploadPart, StagedUpload>>;

export type StorePart = (filename: string, part: UploadPart, stream: Readable) => Promise<void>;

type ReceiveUpload = (
  store: StorePart,
  limit: UploadLimit,
  acceptsPreview: boolean,
) => Promise<void>;

type TransferAction<T> = (transfer: Transfer) => T | Promise<T>;

export interface FileRules {
  requireName: (filename: string) => string;
  minimumBytes: number;
  fileLimit: number;
}

export class TransferManager {

  readonly reader: TransferReader;

  private readonly fileLimit: UploadLimit;

  private readonly partLimit: UploadLimit;

  private readonly acceptsPreview: boolean;

  private readonly operations = new OperationQueue();

  private readonly logger = new Logger(TransferManager.name);

  private writers = 0;

  constructor(
    readonly storage: TransferStorage,
    private readonly options: FileRules,
  ) {

    this.reader = new TransferReader(this, options);
    this.acceptsPreview = storage.mode === 'secure';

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

    await requireDirectory(transfer.directory);

    const record = await this.storage.metadata.transfer(this.storage.mode, uuid);

    if (
      record.digest !== transfer.digest ||
      record.receiveId !== transfer.receiveId ||
      record.expiresAt !== transfer.expiresAt
    ) {
      throw new NotFoundException();
    }

    transfer.manifestJson = record.manifestJson;

    checkExpiry(record);

    if (authorization !== undefined) {
      requireSender(record, authorization);
      this.checkReceiveAccess(transfer);
    }

    return transfer;
  }

  private checkPublication(transfer: Transfer) {

    checkExpiry(transfer);

    this.checkReceiveAccess(transfer);
  }

  private checkReceiveAccess(transfer: Transfer) {

    // On restart the receive marker survives, but the right to write does not.
    if (transfer.receiveId && !transfer.receive?.writable()) {
      throw new UnauthorizedException();
    }
  }

  // Authenticate receive operations under the same lock as publication, without renewing access.
  runReceive<T>(
    rawUuid: string,
    authorization: string | undefined,
    action: (transfer: Transfer, access: ReceiveAccess) => T | Promise<T>,
  ) {

    return this.run(rawUuid, undefined, (transfer) => {

      const { receive } = transfer;

      if (!receive?.writable()) {
        throw new NotFoundException();
      }

      requireSender(transfer, authorization);

      return action(transfer, receive);
    });
  }

  run<T>(rawUuid: string, authorization: string | undefined, action: TransferAction<T>) {

    const uuid = requireGroupId(rawUuid);

    return this.operations.run(uuid, async () => {

      const transfer = await this.active(uuid, authorization);

      const result = await action(transfer);

      if (transfer.removedPath) {
        return result;
      }

      try {

        // A listing or download may have crossed the deadline during filesystem work.
        checkExpiry(transfer);

        if (authorization !== undefined) {
          await this.commit(transfer);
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

  // Writes commit their metadata and deadline together after all filesystem work succeeds.
  write<T>(rawUuid: string, authorization: string | undefined, action: TransferAction<T>) {

    const uuid = requireGroupId(rawUuid);

    return this.operations.run(uuid, async () => {

      const transfer = await this.active(uuid, authorization ?? '');

      return action(transfer);
    });
  }

  private async commit(transfer: Transfer, mutation?: Mutation, now = Date.now()) {

    const { mode, metadata, retention } = this.storage;

    const change = renewal(transfer, retention, now, transfer.receive?.expiresAt);

    await metadata.commit(mode, change, mutation);

    transfer.expiresAt = change.expiresAt;
  }

  async publishManifest(transfer: Transfer, manifest: string) {

    if (transfer.manifestJson !== null) {
      await this.commit(transfer);

      return false;
    }

    const bytes = Buffer.byteLength(manifest);

    await this.ensureCapacity(transfer, bytes);

    this.checkReceiveAccess(transfer);

    // Keep the reservation until SQLite confirms the first publication.
    await this.commit(transfer, { manifest });

    this.storage.budget.reserved -= transfer.manifestReservation;
    this.storage.budget.used += bytes;

    transfer.manifestReservation = 0;
    transfer.manifestJson = manifest;
    transfer.bytes += bytes;

    transfer.receive?.changed();

    return true;
  }

  private async beginUpload(transfer: Transfer) {

    this.storage.limits.acquireUpload();

    try {

      // Staging consumes the shared budget before publication checks the transfer limits.
      if (transfer.count && this.storage.budget.available < this.partLimit.bytes) {
        await this.reclaimExpired(transfer);
      }

      await ensureDirectory(transfer.staging);

    } catch (error) {

      this.storage.limits.releaseUpload();

      throw error;
    }

    this.writers++;

    return transfer;
  }

  private async stageUpload(transfer: Transfer, parts: UploadParts, receive: ReceiveUpload) {

    // The original and optional preview share one allowance, in either multipart order.
    let remaining = this.storage.limits.transferBytes - this.storage.manifestBytes;

    const reserve = (bytes: number) => {

      if (bytes > remaining) {
        throw new TransferTooLargeException();
      }

      this.storage.budget.reserve(bytes);

      remaining -= bytes;
    };

    let pendingName: string | undefined;

    const available = Math.max(0, this.storage.budget.available);

    // Streams run in parallel. Only publication needs the transfer lock.
    await receive(
      (originalName, part, source) => {

        if (
          (part === 'preview' && !this.acceptsPreview) ||
          parts[part] ||
          (pendingName && originalName !== pendingName)
        ) {
          throw new BadRequestException('Expected one file and its matching thumbnail');
        }

        pendingName ??= this.options.requireName(originalName);

        this.requireCurrentTransfer(transfer);

        const limit = part === 'preview' ? this.partLimit : this.fileLimit;

        const stage = new StagedUpload(transfer.staging, source, limit, reserve);

        transfer.pending.set(stage, pendingName);

        parts[part] = stage;

        return stage.finished;
      },
      available < this.partLimit.bytes
        ? { bytes: available, exception: StorageFullException }
        : this.partLimit,
      this.acceptsPreview,
    );

    const { original, preview } = parts;

    if (!original || !pendingName) {
      throw new BadRequestException('Missing file');
    }

    return { name: pendingName, original, preview };
  }

  async upload(
    rawUuid: string,
    authorization: string | undefined,
    receive: ReceiveUpload,
    thumbnails?: ThumbnailService,
  ) {

    const sender = authorization ?? '';

    const transfer = await this.write(rawUuid, sender, (current) => this.beginUpload(current));

    const parts: UploadParts = {};

    try {

      const { name, original, preview } = await this.stageUpload(transfer, parts, receive);

      return await this.operations.run(transfer.uuid, async () => {

        this.requireCurrentTransfer(transfer);

        this.checkPublication(transfer);

        await original.verify(this.options.minimumBytes);

        await preview?.verify();

        // Empty previews follow the normal staging discard path.
        const saved = await this.save(
          transfer,
          sender,
          name,
          original,
          preview?.size ? preview : undefined,
          thumbnails,
        );

        transfer.receive?.changed();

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

  private requireCurrentTransfer(transfer: Transfer) {

    if (transfer.removedPath || this.storage.transfers.get(transfer.uuid) !== transfer) {
      throw new NotFoundException();
    }
  }

  private async inspectFile(transfer: Transfer, file: FileRecord) {

    const { path, folder } = filePaths(transfer, file.uuid);

    const size = (await checkedFile(path))?.size;

    const exists = await directoryExists(folder);

    const [small, large] = exists
      ? await Promise.all([
          regularFile(join(folder, previewNames.small)),
          regularFile(join(folder, previewNames.large)),
        ])
      : [];

    const thumbnailBytes = small?.size ?? 0;

    const thumbnailLargeBytes = large?.size ?? 0;

    const bytes = thumbnailBytes + thumbnailLargeBytes;

    if (
      size !== file.size ||
      size + bytes > transfer.bytes ||
      thumbnailBytes !== file.thumbnailBytes ||
      thumbnailLargeBytes !== file.thumbnailLargeBytes
    ) {
      // Reconcile unexpected growth or truncation before releasing the old bytes.
      await this.storage.recount(transfer);
    }

    return { path, folder, size, previewBytes: exists ? bytes : undefined };
  }

  // Publication is serialized per transfer. Never rename over a previously published original.
  private async allocateFileUuid(transfer: Transfer, previous?: string) {

    for (let attempt = 0; attempt < 3; attempt++) {
      const uuid = randomUUID();

      if (uuid !== previous && !(await regularFile(join(transfer.directory, uuid)))) {
        return uuid;
      }
    }

    throw new ServiceUnavailableException('Unable to allocate a file UUID');
  }

  private async save(
    transfer: Transfer,
    authorization: string,
    filename: string,
    original: StagedUpload,
    preview?: StagedUpload,
    thumbnails?: ThumbnailService,
  ) {

    const { metadata, mode, budget } = this.storage;

    const { uuid } = transfer;

    const previous = await metadata.findByName(mode, uuid, filename);

    const existing = previous && (await this.inspectFile(transfer, previous));

    if (existing?.size === undefined && transfer.count >= this.storage.limits.files) {
      await this.reclaimExpired(transfer, previous?.uuid);

      if (transfer.count >= this.storage.limits.files) {
        throw new FileCountExceededException();
      }
    }

    // A fresh UUID keeps the previous version readable until the metadata write commits.
    const fileUuid = await this.allocateFileUuid(transfer, previous?.uuid);

    const { path, folder } = filePaths(transfer, fileUuid);

    const rendered = await thumbnails?.render(original.path);

    const thumbnailBytes = preview?.size ?? rendered?.small.length ?? 0;

    const thumbnailLargeBytes = rendered?.large.length ?? 0;

    const generated = rendered ? thumbnailBytes + thumbnailLargeBytes : 0;

    const replaced = (existing?.size ?? 0) + (existing?.previewBytes ?? 0);

    const required = original.size + thumbnailBytes + thumbnailLargeBytes - replaced;

    await this.ensureCapacity(
      transfer,
      required + transfer.manifestReservation,
      previous?.uuid,
      generated,
    );

    await this.active(uuid, authorization);

    if (thumbnails) {
      await original.verify(this.options.minimumBytes);
    }

    budget.reserve(generated);

    transfer.bytes += generated;

    let saved: SavedFile;

    try {

      await this.publish(transfer, original, path);

      if (preview) {
        await ensureDirectory(folder);
        await this.publish(transfer, preview, join(folder, previewNames.small));
      }

      if (rendered && thumbnails) {
        await thumbnails.publish(folder, rendered);
      }

      this.checkPublication(transfer);

      const createdAt = Date.now();

      saved = {
        uuid: fileUuid,
        filename,
        size: original.size,
        thumbnailBytes,
        thumbnailLargeBytes,
        createdAt,
        expiresAt: createdAt + this.storage.retention,
      };

      await this.commit(transfer, { save: saved }, createdAt);

    } catch (error) {

      // Discard only the new UUID. The previous publication remains readable.
      const published = !transfer.pending.has(original);

      const previewBytes =
        generated + (preview && !transfer.pending.has(preview) ? preview.size : 0);

      transfer.bytes -= previewBytes + (published ? original.size : 0);

      if (published) {
        await this.discardFile(folder, previewBytes, true);
        await this.discardFile(path, original.size);
      } else {
        budget.used -= generated;
      }

      throw error;
    }

    if (existing?.size === undefined) {
      transfer.count++;
    }

    if (existing) {
      transfer.bytes -= replaced;

      if (existing.previewBytes !== undefined) {
        await this.discardFile(existing.folder, existing.previewBytes, true);
      }

      if (existing.size !== undefined) {
        await this.discardFile(existing.path, existing.size);
      }
    }

    return fileResponse(
      saved,
      thumbnailUrls(mode, uuid, fileUuid, thumbnailBytes, thumbnailLargeBytes),
    );
  }

  private async discardFile(path: string, size: number, directory = false) {

    try {

      await this.storage.discard(path, size, directory);

    } catch {

      // The shared budget still charges discarded bytes until the next successful retry.
      this.logger.error('Unable to remove discarded file');
    }
  }

  private async publish(transfer: Transfer, stage: StagedUpload, path: string) {

    this.checkPublication(transfer);

    await rename(stage.path, path).catch(fileSystemError);

    transfer.bytes += stage.size;

    transfer.pending.delete(stage);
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

    const { metadata, mode } = this.storage;

    for await (const batch of metadata.expired(mode, Date.now(), transfer.uuid)) {
      for (const file of batch) {
        if (file.uuid !== replacing) {
          await this.expire(file, transfer);
        }
      }
    }
  }

  private async expire(file: ExpiredFile, transfer: Transfer) {

    try {

      const { metadata, mode } = this.storage;

      const current = await metadata.find(mode, file.transferUuid, file.uuid);

      // A queued replacement may already own the same filename.
      if (current?.id !== file.id || current.expiresAt > Date.now() || transfer.removedPath) {
        return;
      }

      await this.removeOriginal(transfer, current, true);

    } catch {

      this.logger.error('Unable to reclaim expired upload');
    }
  }

  private async removeOriginal(transfer: Transfer, file: FileRecord, expired = false) {

    const { path, folder, size, previewBytes } = await this.inspectFile(transfer, file);

    // A previous expiry attempt may already have unlinked the file before the row was removed.
    if (size === undefined && !expired) {
      throw new NotFoundException('File not found');
    }

    if (previewBytes !== undefined && (await removeDirectory(folder))) {
      this.storage.budget.used -= previewBytes;
      transfer.bytes -= previewBytes;
    }

    if (size !== undefined) {
      await unlink(path).catch(fileSystemError);
      transfer.count--;
      transfer.bytes -= size;
      this.storage.budget.used -= size;
    }

    if (expired) {
      await this.storage.metadata.remove(file.id);
    } else {
      await this.commit(transfer, { remove: file.id });
    }

    transfer.receive?.changed();
  }

  delete(rawUuid: string, authorization?: string, fileUuid?: string) {

    if (fileUuid !== undefined) {
      requireFileId(fileUuid);
    }

    return this.write(rawUuid, authorization, async (transfer) => {

      if (fileUuid === undefined) {
        return this.storage.remove(transfer);
      }

      const file = await this.storage.metadata.available(
        this.storage.mode,
        transfer.uuid,
        fileUuid,
      );

      await this.removeOriginal(transfer, file);

      for (const [stage, pendingName] of transfer.pending) {
        if (pendingName === file.filename) {
          stage.controller.abort();
        }
      }
    });
  }

  async cleanup() {

    if (!(await isRealPath(this.storage.root))) {
      return;
    }

    await this.storage.retryDiscards();

    if (this.storage.hasUnowned) {
      await this.cleanupUnowned();
    }

    await this.cleanupExpired();
  }

  private async cleanupUnowned() {

    const owned = this.storage.ownedPaths();

    await cleanupUploads(
      this.storage.root,
      this.storage.retention,
      this.logger,
      (path, info) => this.removeExpired(path, info),
      (path) => owned.has(path),
    );

    await this.operations.runExclusive(async () => {

      if (!this.writers) {
        await this.storage.recountUnowned();
      }
    });
  }

  private async cleanupExpired() {

    const { metadata, mode, transfers } = this.storage;

    for await (const batch of metadata.expired(mode, Date.now())) {
      await forEachConcurrent(
        batch,
        (file) =>
          this.operations.run(file.transferUuid, async () => {

            const transfer = transfers.get(file.transferUuid);

            if (transfer) {
              await this.expire(file, transfer);
            }
          }),
        TRANSFER_CONCURRENCY,
      );
    }

    // A failed file removal keeps the row and protects the group until the next sweep.
    const expired = await metadata.expiredTransfers(mode, Date.now());

    const removable = (transfer: Transfer) =>
      canRemoveTransfer(transfer) ||
      (expired.has(transfer.uuid) && transfer.expiresAt <= Date.now());

    await forEachConcurrent(
      [...transfers.values()].filter(removable),
      async ({ uuid }) => {

        try {

          await this.operations.run(uuid, async () => {

            const transfer = transfers.get(uuid);

            if (transfer && removable(transfer)) {
              await this.storage.remove(transfer);
            }
          });

        } catch {

          this.logger.error('Unable to clean transfer');
        }
      },
      TRANSFER_CONCURRENCY,
    );
  }

  private async removeExpired(path: string, info: Stats) {

    const { root, transfers } = this.storage;

    const parts = relative(root, path).split(sep);

    const [group, name] = parts;

    if (parts.length === 1 && (group === previewDirectory || group === stagingDirectory)) {
      return this.operations.runExclusive(async () => {

        const busy = group === stagingDirectory ? this.writers : transfers.size;

        if (!busy) {
          await removeUpload(path, info);
        }
      });
    }

    const uuid = groupId.safeParse(group === previewDirectory ? name : group).data;

    if (!uuid) {
      return removeUpload(path, info);
    }

    // Creation can claim an orphaned preview folder. Check ownership only under the UUID lock.
    await this.operations.run(uuid, async () => {

      if (!transfers.has(uuid)) {
        await removeUpload(path, info);
      }
    });
  }
}
