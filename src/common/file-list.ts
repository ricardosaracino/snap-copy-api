import { join } from 'node:path';
import type { FileRecord } from '../transfer/file-metadata.store.js';
import type { TransferMode } from '../transfer/transfer-routes.js';
import type { Transfer } from '../transfer/transfer-storage.js';
import { forEachConcurrent, listedFile } from './file-system.js';
import type { FileResponse } from './file.dto.js';
import { previewUrls, type ThumbnailUrls } from './preview-paths.js';
import { displayFilename } from './storage-name.js';

type StoredFile = Pick<FileRecord, 'slug' | 'filename' | 'size' | 'expiresAt'>;

export function fileResponse(file: StoredFile, preview?: ThumbnailUrls): FileResponse {

  return {
    slug: file.slug,
    filename: displayFilename(file.filename),
    size: file.size,
    expiresAt: new Date(file.expiresAt).toISOString(),
    thumbnailUrl: preview?.small ?? null,
    thumbnailLargeUrl: preview?.large ?? null,
  };
}

export async function listTransferFiles(
  { directory, thumbs, uuid }: Transfer,
  mode: TransferMode,
  entries: FileRecord[],
  minimumBytes: number,
): Promise<FileResponse[]> {

  const files: FileRecord[] = [];

  const started = Date.now();

  await forEachConcurrent(entries, async (file) => {

    const { uuid: fileUuid, size, expiresAt } = file;

    if (expiresAt <= started || size < minimumBytes) {
      return;
    }

    const metadata = await listedFile(join(directory, fileUuid));

    if (metadata?.size === size) {
      files.push(file);
    }
  });

  if (!files.length) {
    return [];
  }

  files.sort((a, b) => {

    if (a.createdAt !== b.createdAt) {
      return a.createdAt - b.createdAt;
    }

    if (a.slug === b.slug) {
      return 0;
    }

    return a.slug < b.slug ? -1 : 1;
  });

  const urls = await previewUrls(thumbs, uuid, files, mode);

  // A file can expire while the preview directory is being checked.
  const now = Date.now();

  return files
    .filter((file) => file.expiresAt > now)
    .map((file) => fileResponse(file, urls.get(file.slug)));
}
