import { NotFoundException } from '@nestjs/common';
import { join } from 'node:path';
import type { FileRecord } from '../transfer/file-metadata.store.js';
import {
  largeThumbnailRoute,
  type TransferMode,
  transferPrefixes,
  transferRoutes,
} from '../transfer/transfer-routes.js';
import { isRealPath, listedFile } from './file-system.js';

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
  fileUuid: string,
  smallBytes?: number,
  largeBytes?: number,
): ThumbnailUrls {

  const prefix = transferPrefixes[mode] + transferRoutes.thumbnail;

  return {
    small: smallBytes ? `${prefix}/${uuid}/${fileUuid}` : null,
    large: mode === 'standard' && largeBytes ? `${largeThumbnailRoute}/${uuid}/${fileUuid}` : null,
  };
}

export function hasPreview(file: FileRecord, variant: ThumbnailVariant, mode: TransferMode) {

  return variant === 'small'
    ? file.thumbnailBytes > 0
    : mode === 'standard' && file.thumbnailLargeBytes > 0;
}

export async function previewUrls(
  directory: string,
  transferUuid: string,
  file: FileRecord,
  mode: TransferMode,
): Promise<ThumbnailUrls | undefined> {

  const small = hasPreview(file, 'small', mode);

  const large = hasPreview(file, 'large', mode);

  if (!small && !large) {
    return undefined;
  }

  const folder = join(directory, file.uuid);

  if (!(await isRealPath(folder))) {
    return undefined;
  }

  // The caller already limits concurrent files. Check one variant per worker at a time.
  const smallBytes = small ? (await listedFile(join(folder, previewNames.small)))?.size : undefined;

  const largeBytes = large ? (await listedFile(join(folder, previewNames.large)))?.size : undefined;

  return thumbnailUrls(mode, transferUuid, file.uuid, smallBytes, largeBytes);
}
