import { NotFoundException } from '@nestjs/common';
import { join } from 'node:path';
import { listTransferFiles } from '../common/file-list.js';
import { readRegularFile, requireFile, streamRegularFile } from '../common/file-system.js';
import { previewNames, readPreview, type ThumbnailVariant } from '../common/preview-paths.js';
import { displayFilename } from '../common/storage-name.js';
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

      const files = await metadata.files(mode, transfer.uuid);

      return listTransferFiles(transfer, mode, files, this.rules.minimumBytes);
    });
  }

  private async original(transfer: Transfer, slug: string) {

    const { mode, metadata } = this.manager.storage;

    const file = await metadata.available(mode, transfer.uuid, slug);

    if (file.size < this.rules.minimumBytes) {
      throw new NotFoundException('File not found');
    }

    return file;
  }

  async download(uuid: string, slug: string, authorization?: string) {

    this.rules.validate(slug);

    return this.manager.run(uuid, authorization, async (transfer) => {

      const file = await this.original(transfer, slug);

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
    slug: string,
    variant: ThumbnailVariant = 'small',
    authorization?: string,
  ) {

    this.rules.validate(slug);

    const secure = this.manager.storage.mode === 'secure';

    return this.manager.run(uuid, authorization, (transfer) =>
      readPreview(async () => {

        if (secure && variant !== 'small') {
          throw new NotFoundException();
        }

        const file = await this.original(transfer, slug);

        const { path: original, folder } = filePaths(transfer, file.uuid);

        await requireFile(original, file.size, file.size);

        // Avoid opening expired previews and catch an expiry during the read.
        checkFileExpiry(file.expiresAt);

        const path = join(folder, previewNames[variant]);

        const preview = secure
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
