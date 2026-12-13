import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ignoreMissing, streamRegularFile } from '../common/file-system.js';
import type { FileListItemDto } from '../common/file.dto.js';
import { decodeFilename, decodeStorageName, storageDirectory } from '../common/storage-name.js';
import { ThumbnailService } from '../thumbnail/thumbnail.service.js';

@Injectable()
export class DownloadService {

  private readonly root: string;

  constructor(
    config: ConfigService,
    private readonly thumbnails: ThumbnailService,
  ) {
    this.root = resolve(config.get<string>('UPLOAD_DIR', './uploads'));
  }

  async listFiles(uuid: string): Promise<FileListItemDto[]> {

    const directory = storageDirectory(this.root, uuid);

    const entries = await readdir(directory, { withFileTypes: true }).catch(
      ignoreMissing,
    );

    const encFilenames = (entries ?? [])
      .filter(
        (entry) =>
          entry.isFile() && decodeStorageName(entry.name) !== undefined,
      )
      .map((entry) => entry.name)
      .sort();

    const files = await Promise.all(
      encFilenames.map(async (encFilename) => {
        const metadata = await stat(join(directory, encFilename)).catch(
          ignoreMissing,
        );
        if (!metadata?.isFile()) {
          return undefined;
        }

        const [thumbnailUrl, thumbnailLargeUrl] = await Promise.all([
          this.thumbnails.url(uuid, encFilename),
          this.thumbnails.url(uuid, encFilename, 'large'),
        ]);

        return {
          createdAt: metadata.birthtimeMs,
          file: {
            encFilename,
            filename: decodeFilename(encFilename),
            size: metadata.size,
            thumbnailUrl,
            thumbnailLargeUrl,
          },
        };
      }),
    );

    return files
      .filter((file) => file !== undefined)
      .sort((left, right) => left.createdAt - right.createdAt)
      .map(({ file }) => file);
  }

  async getFile(uuid: string, encFilename: string) {
    const filename = decodeFilename(encFilename);
    const path = join(storageDirectory(this.root, uuid), encFilename);

    // Open and validate before streaming, preserving JSON errors for missing files.
    return { filename, ...(await streamRegularFile(path)) };
  }
}
