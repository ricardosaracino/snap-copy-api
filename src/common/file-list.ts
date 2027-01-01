import { join } from 'node:path';
import type { FileRecord } from '../transfer/file-metadata.store.js';
import type { TransferMode } from '../transfer/transfer-routes.js';
import type { Transfer } from '../transfer/transfer-storage.js';
import { forEachConcurrent, listedFile } from './file-system.js';
import type { FileResponse } from './file.dto.js';
import { previewUrls, type ThumbnailUrls } from './preview-paths.js';
import { displayFilename } from './storage-name.js';

type StoredFile = Pick<FileRecord, 'uuid' | 'burn' | 'filename' | 'size' | 'expiresAt'>;

export function fileResponse(file: StoredFile, preview?: ThumbnailUrls): FileResponse {

  return {
    uuid: file.uuid,
    burn: file.burn,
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

  // Keep SQLite's publication order regardless of the order filesystem checks finish.
  const files: FileResponse[] = [];

  await forEachConcurrent(entries, async (file, index) => {

    if (file.size < minimumBytes) {
      return;
    }

    const metadata = await listedFile(join(directory, file.uuid));

    if (metadata?.size === file.size) {
      files[index] = fileResponse(file, await previewUrls(thumbs, uuid, file, mode));
    }
  });

  // Filter also skips empty slots left by missing or unsafe originals.
  const now = Date.now();

  return files.filter((_, index) => entries[index].expiresAt > now);
}
