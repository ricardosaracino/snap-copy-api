import { NotFoundException } from '@nestjs/common';
import { join } from 'node:path';
import { listTransferFiles } from '../common/file-list.js';
import { readRegularFile, requireFile, streamRegularFile } from '../common/file-system.js';
import {
  previewNames,
  previewUrls,
  readPreview,
  type ThumbnailVariant,
} from '../common/preview-paths.js';
import { checkFileExpiry, openOriginal } from '../common/upload-retention.js';
import type { TransferManager } from './transfer-manager.js';
import type { TransferMode } from './transfer-routes.js';

export interface FileRules {
  mode: TransferMode;
  minimumBytes: number;
  decode: (encFilename: string) => string | undefined;
  validate: (encFilename: string) => string;
}

export class TransferReader {

  constructor(
    private readonly manager: TransferManager,
    private readonly rules: FileRules,
  ) {
  }

  async listFiles(uuid: string, authorization?: string) {

    const { decode, minimumBytes, mode } = this.rules;

    return this.manager.run(uuid, authorization, (transfer, normalizedUuid) =>
      listTransferFiles(transfer.directory, this.manager.storage.retention, {
        decode,
        minimumBytes,
        previews: (tokens) => previewUrls(transfer.thumbs, normalizedUuid, tokens, mode),
      }),
    );
  }

  async download(uuid: string, encFilename: string, authorization?: string) {

    const filename = this.rules.validate(encFilename);

    return this.manager.run(uuid, authorization, async (transfer) => {

      const original = await openOriginal(
        join(transfer.directory, encFilename),
        this.manager.storage.retention,
        this.rules.minimumBytes,
      );

      return {
        filename: this.rules.mode === 'standard' ? filename : undefined,
        size: original.size,
        stream: original.stream,
      };
    });
  }

  async thumbnail(
    uuid: string,
    encFilename: string,
    variant: ThumbnailVariant = 'small',
    authorization?: string,
  ) {

    this.rules.validate(encFilename);

    const { minimumBytes, mode } = this.rules;

    const { retention } = this.manager.storage;

    return this.manager.run(uuid, authorization, (transfer) =>
      readPreview(async () => {

        if (mode === 'secure' && variant !== 'small') {
          throw new NotFoundException();
        }

        const original = await requireFile(
          join(transfer.directory, encFilename),
          Infinity,
          minimumBytes,
        );

        // Avoid opening expired previews and catch an expiry during the read.
        checkFileExpiry(original, retention);

        const path = join(transfer.thumbs, encFilename, previewNames[variant]);

        const preview =
          mode === 'secure' ? await streamRegularFile(path, 1) : await readRegularFile(path);

        if (!preview || (Buffer.isBuffer(preview) && !preview.length)) {
          return undefined;
        }

        checkFileExpiry(original, retention, Buffer.isBuffer(preview) ? undefined : preview.stream);

        return preview;
      }),
    );
  }
}
