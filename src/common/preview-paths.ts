import { NotFoundException } from '@nestjs/common';
import { join } from 'node:path';
import {
  FILE_CONCURRENCY,
  forEachConcurrent,
  isRealPath,
  listedFile,
  readDirectory,
} from './file-system.js';
import {
  largeThumbnailRoute,
  type TransferMode,
  transferPrefixes,
  transferRoutes,
} from '../transfer/transfer-routes.js';

export const previewNames = {
  small: 'thumbnail.webp',
  large: 'thumbnail-large.webp',
};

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

export async function previewUrls(
  directory: string,
  uuid: string,
  encFilenames: readonly string[],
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

  const prefix = transferPrefixes[mode] + transferRoutes.thumbnail;

  const available = encFilenames.filter((encFilename) => folders.has(encFilename));

  await forEachConcurrent(
    available,
    async (encFilename) => {

      const folder = join(directory, encFilename);

      if (!(await isRealPath(folder))) {
        return;
      }

      const [small, large] = await Promise.all([
        listedFile(join(folder, previewNames.small)),
        secure ? undefined : listedFile(join(folder, previewNames.large)),
      ]);

      urls.set(encFilename, {
        small: small?.size ? `${prefix}/${uuid}/${encFilename}` : null,
        large: large?.size ? `${largeThumbnailRoute}/${uuid}/${encFilename}` : null,
      });
    },
    secure ? FILE_CONCURRENCY : FILE_CONCURRENCY / 2,
  );

  return urls;
}
