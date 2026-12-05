import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import sharp from 'sharp';
import { ignoreMissing, openRegularFile } from '../common/file-system.js';
import { decodeFilename, storageDirectory } from '../common/storage-name.js';

@Injectable()
export class ThumbnailService {

  private readonly root: string;
  private readonly thumbnailRoot: string;

  constructor(config: ConfigService) {
    this.root = resolve(config.get<string>('UPLOAD_DIR', './uploads'));
    this.thumbnailRoot = join(this.root, '.thumbnails');
  }

  async render(path: string): Promise<Buffer | null> {

    const { file } = await openRegularFile(path);

    const header = Buffer.alloc(12);

    try {
      await file.read(header, 0, header.length, 0);
    } finally {
      await file.close();
    }

    if (!isSupportedImage(header)) {
      return null;
    }

    const transform = sharp({ pages: 1, animated: false })
      .autoOrient()
      .resize(256, 256, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 });

    try {

      const [, data] = await Promise.all([
        pipeline(createReadStream(path), transform),
        transform.toBuffer(),
      ]);

      return data;

    } catch (error) {
      // Corrupt/unsupported images still upload. Filesystem failures must surface.
      if (error instanceof Error && 'code' in error) {
        throw error;
      }
      return null;
    }
  }

  async publish(
    uuid: string,
    encFilename: string,
    data: Buffer,
  ): Promise<void> {

    const directory = this.directory(uuid, encFilename);

    await mkdir(directory, { recursive: true });

    const temporary = join(directory, `${randomUUID()}.tmp`);

    try {
      await writeFile(temporary, data, { flag: 'wx' });
      await rename(temporary, this.path(uuid, encFilename));
    } finally {
      await unlink(temporary).catch(ignoreMissing);
    }
  }

  async remove(uuid: string, encFilename: string): Promise<void> {
    // Validated/encoded path segments keep removal inside this file's preview directory.
    await rm(this.directory(uuid, encFilename), {
      recursive: true,
      force: true,
    });
  }

  async url(uuid: string, encFilename: string): Promise<string | null> {
    const metadata = await stat(this.path(uuid, encFilename)).catch(ignoreMissing);
    return metadata?.isFile()
      ? `/thumbnail/${encodeURIComponent(uuid)}/${encFilename}`
      : null;
  }

  async get(uuid: string, encFilename: string) {

    const path = this.path(uuid, encFilename);
    const original = join(storageDirectory(this.root, uuid), encFilename);
    const [originalMetadata, thumbnailMetadata] = await Promise.all([
      stat(original).catch(ignoreMissing),
      stat(path).catch(ignoreMissing),
    ]);

    if (!originalMetadata?.isFile() || !thumbnailMetadata?.isFile()) {
      throw new NotFoundException('Thumbnail not found');
    }

    const data = await readFile(path).catch(ignoreMissing);

    if (!data) {
      throw new NotFoundException('Thumbnail not found');
    }

    return { data };
  }

  private path(uuid: string, encFilename: string): string {
    return join(this.directory(uuid, encFilename), 'thumbnail.webp');
  }

  private directory(uuid: string, encFilename: string): string {
    decodeFilename(encFilename);
    return join(storageDirectory(this.thumbnailRoot, uuid), encFilename);
  }
}

function isSupportedImage(header: Buffer): boolean {
  return (
    header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
    header.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) ||
    ['GIF87a', 'GIF89a'].includes(header.toString('ascii', 0, 6)) ||
    (header.toString('ascii', 0, 4) === 'RIFF' &&
      header.toString('ascii', 8, 12) === 'WEBP')
  );
}
