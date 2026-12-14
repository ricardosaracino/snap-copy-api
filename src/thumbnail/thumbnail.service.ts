import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import sharp from 'sharp';
import { ignoreMissing, openRegularFile } from '../common/file-system.js';
import { decodeFilename, storageDirectory } from '../common/storage-name.js';
import { VideoFrameService } from './video-frame.service.js';

export type ThumbnailVariant = 'small' | 'large';
export type RenderedThumbnails = Record<ThumbnailVariant, Buffer>;

@Injectable()
export class ThumbnailService {
  private readonly root: string;
  private readonly thumbnailRoot: string;

  constructor(
    config: ConfigService,
    private readonly videos: VideoFrameService,
  ) {
    this.root = resolve(config.get<string>('UPLOAD_DIR', './uploads'));
    this.thumbnailRoot = join(this.root, '.thumbnails');
  }

  async render(path: string): Promise<RenderedThumbnails | null> {
    const { file } = await openRegularFile(path);

    const header = Buffer.alloc(12);

    try {
      await file.read(header, 0, header.length, 0);
    } finally {
      await file.close();
    }

    const source = isSupportedImage(header)
      ? path
      : await this.videos.extract(path);
    if (!source) return null;

    try {
      // Finish both sizes from the same image or video frame before publishing either.
      return {
        small: await renderImage(source, 256),
        large: await renderImage(source, 768),
      };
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
    data: RenderedThumbnails,
  ): Promise<void> {
    const directory = this.directory(uuid, encFilename);

    await mkdir(directory, { recursive: true });

    try {
      for (const variant of ['small', 'large'] as const) {
        const temporary = join(directory, `${randomUUID()}.tmp`);
        try {
          await writeFile(temporary, data[variant], { flag: 'wx' });
          await rename(temporary, this.path(uuid, encFilename, variant));
        } finally {
          await unlink(temporary).catch(ignoreMissing);
        }
      }
    } catch (error) {
      await this.remove(uuid, encFilename);
      throw error;
    }
  }

  async remove(uuid: string, encFilename: string): Promise<void> {
    // Validated/encoded path segments keep removal inside this file's preview directory.
    await rm(this.directory(uuid, encFilename), {
      recursive: true,
      force: true,
    });
  }

  async url(
    uuid: string,
    encFilename: string,
    variant: ThumbnailVariant = 'small',
  ): Promise<string | null> {
    const metadata = await stat(this.path(uuid, encFilename, variant)).catch(
      ignoreMissing,
    );
    const prefix = variant === 'large' ? '/thumbnail/large' : '/thumbnail';
    return metadata?.isFile()
      ? `${prefix}/${encodeURIComponent(uuid)}/${encFilename}`
      : null;
  }

  async get(
    uuid: string,
    encFilename: string,
    variant: ThumbnailVariant = 'small',
  ) {
    const path = this.path(uuid, encFilename, variant);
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

  private path(
    uuid: string,
    encFilename: string,
    variant: ThumbnailVariant,
  ): string {
    const filename =
      variant === 'large' ? 'thumbnail-large.webp' : 'thumbnail.webp';
    return join(this.directory(uuid, encFilename), filename);
  }

  private directory(uuid: string, encFilename: string): string {
    decodeFilename(encFilename);
    return join(storageDirectory(this.thumbnailRoot, uuid), encFilename);
  }
}

async function renderImage(
  source: string | Buffer,
  size: number,
): Promise<Buffer> {
  const transform = sharp({ pages: 1, animated: false })
    .autoOrient()
    .resize(size, size, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80 });

  const [, data] = await Promise.all([
    pipeline(
      typeof source === 'string'
        ? createReadStream(source)
        : Readable.from([source]),
      transform,
    ),
    transform.toBuffer(),
  ]);
  return data;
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
