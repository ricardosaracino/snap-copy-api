import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { forEachInBatches, ignoreMissing, streamRegularFile } from '../common/file-system.js';
import type { FileListItemDto, FileResponseDto } from '../common/file.dto.js';
import {
  decodeFilename,
  decodeStorageName,
  storageDirectory,
  uploadRoot,
} from '../common/storage-name.js';
import { retentionStartMs, uploadRetentionMs } from '../common/upload-retention.js';
import { ThumbnailService } from '../thumbnail/thumbnail.service.js';

interface StoredFile extends FileResponseDto {
  size: number;
  createdAt: number;
}

@Injectable()
export class DownloadService {

  private readonly root: string;

  private readonly retentionMs: number;

  constructor(
    config: ConfigService,
    private readonly thumbnails: ThumbnailService,
  ) {

    this.root = uploadRoot(config);
    this.retentionMs = uploadRetentionMs(config);
  }

  async listFiles(uuid: string): Promise<FileListItemDto[]> {

    const directory = storageDirectory(this.root, uuid);

    const entries = await readdir(directory, { withFileTypes: true }).catch(ignoreMissing);

    const files: StoredFile[] = [];

    await forEachInBatches(entries ?? [], async (entry) => {

      if (!entry.isFile()) {
        return;
      }

      const encFilename = entry.name;

      const filename = decodeStorageName(encFilename);

      if (filename === undefined) {
        return;
      }

      const metadata = await stat(join(directory, encFilename)).catch(ignoreMissing);

      if (!metadata?.isFile()) {
        return;
      }

      files.push({
        encFilename,
        filename,
        size: metadata.size,
        createdAt: retentionStartMs(metadata),
      });
    });

    if (!files.length) {
      return [];
    }

    const previews = await this.thumbnails.listUrls(
      uuid,
      files.map((file) => file.encFilename),
    );

    files.sort((a, b) => {

      if (a.createdAt !== b.createdAt) {
        return a.createdAt - b.createdAt;
      }

      if (a.encFilename === b.encFilename) {
        return 0;
      }

      return a.encFilename < b.encFilename ? -1 : 1;
    });

    return files.map(({ encFilename, filename, size, createdAt }) => {

      const urls = previews.get(encFilename);

      return {
        encFilename,
        filename,
        size,
        // Cleanup checks whole milliseconds, but file timestamps can be fractional.
        expiresAt: new Date(Math.ceil(createdAt) + this.retentionMs).toISOString(),
        thumbnailUrl: urls?.small ?? null,
        thumbnailLargeUrl: urls?.large ?? null,
      };
    });
  }

  async getFile(uuid: string, encFilename: string) {

    const filename = decodeFilename(encFilename);

    const path = join(storageDirectory(this.root, uuid), encFilename);

    // Open and validate before streaming, preserving JSON errors for missing files.
    return { filename, ...(await streamRegularFile(path)) };
  }
}
