import { NotFoundException } from '@nestjs/common';
import { join } from 'node:path';
import {
  largeThumbnailRoute,
  type TransferMode,
  transferPrefixes,
  transferRoutes,
} from '../transfer/transfer-routes.js';
import {
  FILE_CONCURRENCY,
  forEachConcurrent,
  isRealPath,
  listedFile,
  readDirectory,
} from './file-system.js';

export const previewNames = {
  small: 'thumbnail.webp',
  large: 'thumbnail-large.webp',
};

export const previewSizes = { small: 256, large: 768 };

export type ThumbnailVariant = keyof typeof previewNames;

export type ThumbnailUrls = Record<ThumbnailVariant, string | null>;

// Both buffered and streamed previews use the same error for an unavailable variant or original.
export async function readPreview<T>(load: () => Promise<T | undefined>): Promise<T> {

  try {

    const preview = await load();

    if (preview !== undefined) {
      return preview;
    }

  } catch (error) {

    if (!(error instanceof NotFoundException)) {
      throw error;
    }
  }

  throw new NotFoundException('Thumbnail not found');
}

export function thumbnailUrls(
  mode: TransferMode,
  uuid: string,
  slug: string,
  smallBytes?: number,
  largeBytes?: number,
): ThumbnailUrls {

  const prefix = transferPrefixes[mode] + transferRoutes.thumbnail;

  return {
    small: smallBytes ? `${prefix}/${uuid}/${slug}` : null,
    large: largeBytes ? `${largeThumbnailRoute}/${uuid}/${slug}` : null,
  };
}

export async function previewUrls(
  directory: string,
  transferUuid: string,
  files: readonly { uuid: string; slug: string }[],
  mode: TransferMode,
): Promise<Map<string, ThumbnailUrls>> {

  const urls = new Map<string, ThumbnailUrls>();

  const entries = await readDirectory(directory);

  if (!entries.length) {
    return urls;
  }

  // Only probe preview directories that exist for the requested originals.
  const folders = new Set<string>();

  for (const entry of entries) {
    if (entry.isDirectory()) {
      folders.add(entry.name);
    }
  }

  const secure = mode === 'secure';

  const available = files.filter(({ uuid }) => folders.has(uuid));

  await forEachConcurrent(
    available,
    async ({ uuid, slug }) => {

      const folder = join(directory, uuid);

      if (!(await isRealPath(folder))) {
        return;
      }

      const [small, large] = await Promise.all([
        listedFile(join(folder, previewNames.small)),
        secure ? undefined : listedFile(join(folder, previewNames.large)),
      ]);

      urls.set(slug, thumbnailUrls(mode, transferUuid, slug, small?.size, large?.size));
    },
    secure ? FILE_CONCURRENCY : FILE_CONCURRENCY / 2,
  );

  return urls;
}
