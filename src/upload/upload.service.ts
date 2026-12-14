import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { MulterModuleOptions } from '@nestjs/platform-express';
import { diskStorage } from 'multer';

import { mkdir as createDirectory } from 'node:fs';
import { mkdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { fileSystemError, ignoreMissing } from '../common/file-system.js';
import type { FileResponseDto } from '../common/file.dto.js';
import {
  decodeFilename,
  encodeStorageName,
  storageDirectory,
  uploadRoot,
} from '../common/storage-name.js';
import { ThumbnailService } from '../thumbnail/thumbnail.service.js';

@Injectable()
export class UploadService {

  private readonly root: string;

  private readonly operations = new Map<string, Promise<unknown>>();

  constructor(
    config: ConfigService,
    private readonly thumbnails: ThumbnailService,
  ) {

    this.root = uploadRoot(config);
  }

  static createMulterOptions(this: void, config: ConfigService): MulterModuleOptions {

    const directory = join(uploadRoot(config), '.incoming');

    // Multer generates a unique temporary name and cleans up rejected uploads.
    const storage = diskStorage({
      destination: (_request, _file, callback) => {

        createDirectory(directory, { recursive: true }, (error) => callback(error, directory));
      },
    });

    return { defParamCharset: 'utf8', storage };
  }

  async saveFile(uuid: string, file: Express.Multer.File): Promise<FileResponseDto> {

    try {

      const filename = file.originalname;

      const encFilename = encodeStorageName(filename);

      const directory = storageDirectory(this.root, uuid);

      const path = join(directory, encFilename);

      return await this.serialize(path, async () => {

        const previews = await this.thumbnails.render(file.path);

        await mkdir(directory, { recursive: true });

        await this.thumbnails.remove(uuid, encFilename);

        await rename(file.path, path);

        if (previews) {
          await this.thumbnails.publish(uuid, encFilename, previews);
        }

        return { encFilename, filename };
      });

    } catch (error) {

      await unlink(file.path).catch(ignoreMissing);

      throw error;
    }
  }

  async deleteFile(uuid: string, encFilename: string): Promise<void> {

    decodeFilename(encFilename);

    const path = join(storageDirectory(this.root, uuid), encFilename);

    await this.serialize(path, async () => {

      const metadata = await stat(path).catch(fileSystemError);

      if (!metadata.isFile()) {
        throw new NotFoundException('File not found');
      }

      await unlink(path).catch(fileSystemError);

      await this.thumbnails.remove(uuid, encFilename);
    });
  }

  private async serialize<T>(path: string, action: () => Promise<T>): Promise<T> {

    // Queue the next writer even if the previous operation failed.
    const operation = Promise.resolve(this.operations.get(path)).then(action, action);

    this.operations.set(path, operation);

    try {

      return await operation;

    } finally {

      if (this.operations.get(path) === operation) {
        this.operations.delete(path);
      }
    }
  }
}
