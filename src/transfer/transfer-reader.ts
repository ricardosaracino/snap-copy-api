import { NotFoundException } from '@nestjs/common';
import { join } from 'node:path';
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

export class TransferReader {

  constructor(
    private readonly manager: TransferManager,
    private readonly rules: FileRules,
  ) {
  }

  async listFiles(uuid: string, authorization?: string) {

    const { mode, metadata } = this.manager.storage;

    return this.manager.run(uuid, authorization, async (transfer) => {

      const files = await metadata.files(mode, transfer.uuid, Date.now());

      return listTransferFiles(transfer, mode, files, this.rules.minimumBytes);
    });
  }

  private async original(transfer: Transfer, fileUuid: string) {

    const { mode, metadata } = this.manager.storage;

    const file = await metadata.available(mode, transfer.uuid, fileUuid);

    if (file.size < this.rules.minimumBytes) {
      throw new NotFoundException('File not found');
    }

    return file;
  }

  async download(uuid: string, fileUuid: string, authorization?: string) {

    requireFileUuid(fileUuid);

    return this.manager.run(uuid, authorization, async (transfer) => {

      const file = await this.original(transfer, fileUuid);

      const path = join(transfer.directory, file.uuid);

      const original = await streamRegularFile(path, file.size, file.size);

      checkFileExpiry(file.expiresAt, original.stream);

      return {
        ...original,
        filename:
          this.manager.storage.mode === 'standard' ? displayFilename(file.filename) : undefined,
      };
    });
  }

  async thumbnail(
    uuid: string,
    fileUuid: string,
    variant: ThumbnailVariant = 'small',
    authorization?: string,
  ) {

    requireFileUuid(fileUuid);

    const { mode } = this.manager.storage;

    return this.manager.run(uuid, authorization, (transfer) =>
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
    );
  }
}
