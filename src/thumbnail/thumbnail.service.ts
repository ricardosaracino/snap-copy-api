import { Injectable } from '@nestjs/common';
import { fileTypeFromFile } from 'file-type';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import sharp, { type Sharp } from 'sharp';
import {
  ensureDirectory,
  fileSystemError,
  PRIVATE_FILE_MODE,
  removeDirectory,
} from '../common/file-system.js';
import { previewNames, previewSizes, type ThumbnailVariant } from '../common/preview-paths.js';
import { VideoFrameService } from './video-frame.service.js';

const imageTypes = new Set(['image/jpeg', 'image/png', 'image/apng', 'image/gif', 'image/webp']);

const WEBP_QUALITY = 80;

type RenderedThumbnails = Record<ThumbnailVariant, Buffer>;

// Corrupt media can still be uploaded. A storage failure must stop publication.
function handleMediaError(error: unknown): null {

  if (error instanceof Error && 'code' in error) {
    fileSystemError(error);
  }

  return null;
}

@Injectable()
export class ThumbnailService {

  constructor(private readonly videos: VideoFrameService) {
  }

  async render(path: string): Promise<RenderedThumbnails | null> {

    const type = await fileTypeFromFile(path).catch(handleMediaError);

    if (!type) {
      return null;
    }

    const source = imageTypes.has(type.mime) ? path : await this.videos.extract(path, type.mime);

    if (!source) {
      return null;
    }

    try {

      // Stream an original once. FFmpeg already returned a complete frame in memory.
      const image = (typeof source === 'string' ? sharp({ pages: 1 }) : sharp(source)).autoOrient();

      const [small, large] = await Promise.all([
        renderImage(image.clone(), previewSizes.small),
        renderImage(image, previewSizes.large),
        typeof source === 'string' ? pipeline(createReadStream(source), image) : undefined,
      ]);

      return { small, large };

    } catch (error) {

      return handleMediaError(error);
    }
  }

  async publish(directory: string, data: RenderedThumbnails): Promise<void> {

    await ensureDirectory(directory);

    try {

      for (const variant of ['small', 'large'] as const) {
        const temporary = join(directory, `${randomUUID()}.tmp`);

        await writeFile(temporary, data[variant], { flag: 'wx', mode: PRIVATE_FILE_MODE });
        await rename(temporary, join(directory, previewNames[variant]));
      }

    } catch (error) {

      await removeDirectory(directory);

      throw error;
    }
  }
}

function renderImage(image: Sharp, size: number): Promise<Buffer> {

  return image
    .resize(size, size, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: WEBP_QUALITY })
    .toBuffer();
}
