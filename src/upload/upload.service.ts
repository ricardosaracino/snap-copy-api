import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { MulterModuleOptions } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs';
import { mkdir as makeDirectory, rename, rmdir, stat, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileSystemError, ignoreMissing } from '../common/file-system.js';
import type { FileResponseDto } from '../common/file.dto.js';
import { decodeFilename, storageDirectory } from '../common/storage-name.js';
import { ThumbnailService } from '../thumbnail/thumbnail.service.js';

@Injectable()
export class UploadService {

  private readonly root: string;
  private readonly operations = new Map<string, Promise<unknown>>();

  constructor(
    config: ConfigService,
    private readonly thumbnails: ThumbnailService,
  ) {
    this.root = resolve(config.get<string>('UPLOAD_DIR', './uploads'));
  }

  static createMulterOptions(
    this: void,
    config: ConfigService,
  ): MulterModuleOptions {

    const storage = diskStorage({
      destination: (_request, _file, callback) => {
        const directory = join(
          config.get<string>('UPLOAD_DIR', './uploads'),
          '.incoming',
          randomUUID(),
        );
        mkdir(directory, { recursive: true }, (error) =>
          callback(error, directory),
        );
      },
      filename: (_request, file, callback) => {
        const encFilename = Buffer.from(file.originalname, 'utf8').toString(
          'base64url',
        );
        callback(null, encFilename);
      },
    });

    const removeFile = storage._removeFile.bind(storage);

    storage._removeFile = (request, file, callback) => {
      const directory = file.destination;
      removeFile(request, file, (error) => {
        void rmdir(directory)
          .catch(ignoreMissing)
          .then(
            () => callback(error),
            (cleanupError: Error) => callback(error ?? cleanupError),
          );
      });
    };

    return { defParamCharset: 'utf8', storage };
  }

  async saveFile(
    uuid: string,
    file: Express.Multer.File,
  ): Promise<FileResponseDto> {

    const encFilename = file.filename;
    const filename = decodeFilename(encFilename);
    const directory = storageDirectory(this.root, uuid);
    const path = join(directory, encFilename);

    try {
      return await this.serialize(path, async () => {
        const thumbnail = await this.thumbnails.render(file.path);
        await makeDirectory(directory, { recursive: true });
        await this.thumbnails.remove(uuid, encFilename);
        await rename(file.path, path);
        if (thumbnail) {
          await this.thumbnails.publish(uuid, encFilename, thumbnail);
        }
        return { encFilename, filename };
      });
    } finally {
      await unlink(file.path).catch(ignoreMissing);
      await rmdir(file.destination).catch(ignoreMissing);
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

  private async serialize<T>(
    path: string,
    action: () => Promise<T>,
  ): Promise<T> {
    // One writer per file, including deletes, so a preview cannot outlive its original.
    const previous = this.operations.get(path) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(action);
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
