import { Injectable } from '@nestjs/common';
import { fileTypeFromFile } from 'file-type';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import sharp, { type Sharp } from 'sharp';
import { fileSystemError } from '../common/file-system.js';
import { previewSizes, type ThumbnailVariant } from '../common/preview-paths.js';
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
}

function renderImage(image: Sharp, size: number): Promise<Buffer> {

  return image
    .resize(size, size, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: WEBP_QUALITY })
    .toBuffer();
}
