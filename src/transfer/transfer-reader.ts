import { BadRequestException, NotFoundException } from '@nestjs/common';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { listTransferFiles } from '../common/file-list.js';
import { readRegularFile, requireFile, streamRegularFile } from '../common/file-system.js';
import {
  hasPreview,
  previewNames,
  readPreview,
  type ThumbnailVariant,
} from '../common/preview-paths.js';
import { displayFilename, requireFileUuid } from '../common/storage-name.js';
import { checkFileExpiry } from '../common/upload-retention.js';
import type { FileRules, TransferManager } from './transfer-manager.js';
import { filePaths } from './transfer-paths.js';
import type { Transfer } from './transfer-storage.js';

// A failed expiry check or sender renewal leaves ownership with the reader.
async function discardDownload(
  file: Buffer | { stream: Readable; claim?: { end(complete: boolean): Promise<unknown> } },
) {

  if (!Buffer.isBuffer(file)) {
    file.stream.destroy();
    await file.claim?.end(false);
  }
}

export class TransferReader {

  constructor(
    private readonly manager: TransferManager,
    private readonly rules: FileRules,
  ) {
  }

  async listing(uuid: string, authorization?: string) {

    return this.manager.run(uuid, authorization, async (transfer) => ({
      files: await this.list(transfer),
      receipts: !!transfer.delivery,
    }));
  }

  async list(transfer: Transfer) {

    const { mode, metadata } = this.manager.storage;

    const files = await metadata.files(mode, transfer.uuid, Date.now());

    return listTransferFiles(transfer, mode, files, this.rules.minimumBytes);
  }

  private async original(transfer: Transfer, fileUuid: string) {

    const { mode, metadata } = this.manager.storage;

    const file = await metadata.available(mode, transfer.uuid, fileUuid);

    if (file.size < this.rules.minimumBytes) {
      throw new NotFoundException('File not found');
    }

    return file;
  }

  async download(uuid: string, fileUuid: string, authorization?: string, head = false) {

    requireFileUuid(fileUuid);

    return this.manager.run(
      uuid,
      authorization,
      async (transfer) => {

        const file = await this.original(transfer, fileUuid);

        if (head && file.burn) {
          throw new BadRequestException();
        }

        const path = join(transfer.directory, file.uuid);

        const original = await streamRegularFile(path, file.size, file.size);

        try {

          checkFileExpiry(file.expiresAt);

          // The file lookup and claim share the transfer queue with burn edits and replacements.
          const claim =
            transfer.delivery && !head
              ? await this.manager.delivery.claim(transfer, file)
              : undefined;

          return {
            ...original,
            claim,
            filename:
              this.manager.storage.mode === 'standard' ? displayFilename(file.filename) : undefined,
          };

        } catch (error) {

          original.stream.destroy();

          throw error;
        }
      },
      discardDownload,
    );
  }

  async thumbnail(
    uuid: string,
    fileUuid: string,
    variant: ThumbnailVariant = 'small',
    authorization?: string,
  ) {

    requireFileUuid(fileUuid);

    const { mode } = this.manager.storage;

    return this.manager.run(
      uuid,
      authorization,
      (transfer) =>
        readPreview(async () => {

          const file = await this.original(transfer, fileUuid);

          if (!hasPreview(file, variant, mode)) {
            return undefined;
          }

          const { path: original, folder } = filePaths(transfer, file.uuid);

          await requireFile(original, file.size, file.size);

          // Avoid opening expired previews and catch an expiry during the read.
          checkFileExpiry(file.expiresAt);

          const path = join(folder, previewNames[variant]);

          const preview =
            mode === 'secure'
              ? await streamRegularFile(path, Infinity, 1)
              : await readRegularFile(path);

          if (Buffer.isBuffer(preview) && !preview.length) {
            return undefined;
          }

          checkFileExpiry(file.expiresAt, Buffer.isBuffer(preview) ? undefined : preview.stream);

          return preview;
        }),
      discardDownload,
    );
  }
}
