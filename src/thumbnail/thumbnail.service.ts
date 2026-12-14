import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { fileTypeFromFile } from 'file-type';

import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

import sharp, { type Sharp } from 'sharp';

import { fileSystemError, forEachInBatches, ignoreMissing } from '../common/file-system.js';
import { decodeFilename, storageDirectory, uploadRoot } from '../common/storage-name.js';
import { VideoFrameService } from './video-frame.service.js';

const imageTypes = new Set(['image/jpeg', 'image/png', 'image/apng', 'image/gif', 'image/webp']);

const previewNames = {
  small: 'thumbnail.webp',
  large: 'thumbnail-large.webp',
};

export type ThumbnailVariant = keyof typeof previewNames;

type RenderedThumbnails = Record<ThumbnailVariant, Buffer>;

type ThumbnailUrls = Record<ThumbnailVariant, string | null>;

@Injectable()
export class ThumbnailService {

  private readonly root: string;

  private readonly thumbnailRoot: string;

  constructor(
    config: ConfigService,
    private readonly videos: VideoFrameService,
  ) {

    this.root = uploadRoot(config);
    this.thumbnailRoot = join(this.root, '.thumbnails');
  }

  async render(path: string): Promise<RenderedThumbnails | null> {

    const type = await fileTypeFromFile(path).catch((error: unknown) => {

      // Malformed media may fail detection. Storage failures still fail the upload.
      if (error instanceof Error && 'code' in error) {
        fileSystemError(error);
      }

      return undefined;
    });

    if (!type) {
      return null;
    }

    const source = imageTypes.has(type.mime) ? path : await this.videos.extract(path, type.mime);

    if (!source) {
      return null;
    }

    try {

      // Both transforms share the input stream and resize from the original.
      const image = sharp({ pages: 1 }).autoOrient();

      const [small, large] = await Promise.all([
        renderImage(image.clone(), 256),
        renderImage(image, 768),
        pipeline(typeof source === 'string' ? createReadStream(source) : [source], image),
      ]);

      return { small, large };

    } catch (error) {

      // Corrupt/unsupported images still upload. Filesystem failures must surface.
      if (error instanceof Error && 'code' in error) {
        throw error;
      }

      return null;
    }
  }

  async publish(uuid: string, encFilename: string, data: RenderedThumbnails): Promise<void> {

    const directory = this.directory(uuid, encFilename);

    await mkdir(directory, { recursive: true });

    try {

      for (const variant of ['small', 'large'] as const) {
        const temporary = join(directory, `${randomUUID()}.tmp`);

        await writeFile(temporary, data[variant], { flag: 'wx' });
        await rename(temporary, join(directory, previewNames[variant]));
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

  async listUrls(
    uuid: string,
    encFilenames: readonly string[],
  ): Promise<Map<string, ThumbnailUrls>> {

    const urls = new Map<string, ThumbnailUrls>();

    const directory = storageDirectory(this.thumbnailRoot, uuid);

    const entries = await readdir(directory, { withFileTypes: true }).catch(ignoreMissing);

    if (!entries?.length) {
      return urls;
    }

    // Only probe preview directories that exist for the requested originals.
    const folders = new Set(
      entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
    );

    const encodedUuid = encodeURIComponent(uuid);

    const available = encFilenames.filter((name) => folders.has(name));

    await forEachInBatches(available, async (name) => {

      const previews = await readdir(join(directory, name), {
        withFileTypes: true,
      }).catch(ignoreMissing);

      if (!previews) {
        return;
      }

      const has = (filename: string) =>
        previews.some((entry) => entry.isFile() && entry.name === filename);

      urls.set(name, {
        small: has(previewNames.small) ? `/thumbnail/${encodedUuid}/${name}` : null,
        large: has(previewNames.large) ? `/thumbnail/large/${encodedUuid}/${name}` : null,
      });
    });

    return urls;
  }

  async get(uuid: string, encFilename: string, variant: ThumbnailVariant = 'small') {

    const path = join(this.directory(uuid, encFilename), previewNames[variant]);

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

    return data;
  }

  private directory(uuid: string, encFilename: string): string {

    decodeFilename(encFilename);

    return join(storageDirectory(this.thumbnailRoot, uuid), encFilename);
  }
}

function renderImage(image: Sharp, size: number): Promise<Buffer> {

  return image
    .resize(size, size, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80 })
    .toBuffer();
}
