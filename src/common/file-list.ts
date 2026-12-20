import { join } from 'node:path';
import { forEachConcurrent, listedFile, readDirectory } from './file-system.js';
import type { FileListItemDto, FileResponseDto } from './file.dto.js';
import type { ThumbnailUrls } from './preview-paths.js';
import { fileExpiryMs } from './upload-retention.js';

interface StoredFile extends FileResponseDto {
  size: number;
  expiresAt: number;
}

interface ListingOptions {
  decode: (token: string) => string | undefined;
  previews: (tokens: string[]) => Promise<Map<string, ThumbnailUrls>>;
  minimumBytes?: number;
}

export async function listTransferFiles(
  directory: string,
  retentionMs: number,
  { decode, previews, minimumBytes = 0 }: ListingOptions,
): Promise<FileListItemDto[]> {

  const entries = await readDirectory(directory);

  const files: StoredFile[] = [];

  const started = Date.now();

  await forEachConcurrent(entries, async (entry) => {

    if (!entry.isFile()) {
      return;
    }

    const encFilename = entry.name;

    const filename = decode(encFilename);

    if (filename === undefined) {
      return;
    }

    const metadata = await listedFile(join(directory, encFilename));

    if (!metadata || metadata.size < minimumBytes) {
      return;
    }

    const expiresAt = fileExpiryMs(metadata, retentionMs);

    if (expiresAt > started) {
      files.push({ encFilename, filename, size: metadata.size, expiresAt });
    }
  });

  if (!files.length) {
    return [];
  }

  files.sort((a, b) => {

    if (a.expiresAt !== b.expiresAt) {
      return a.expiresAt - b.expiresAt;
    }

    if (a.encFilename === b.encFilename) {
      return 0;
    }

    return a.encFilename < b.encFilename ? -1 : 1;
  });

  const urls = await previews(files.map((file) => file.encFilename));

  // A file can expire while the preview directory is being checked.
  const now = Date.now();

  const result: FileListItemDto[] = [];

  for (const { encFilename, filename, size, expiresAt } of files) {
    if (expiresAt <= now) {
      continue;
    }

    const preview = urls.get(encFilename);

    result.push({
      encFilename,
      filename,
      size,
      expiresAt: new Date(expiresAt).toISOString(),
      thumbnailUrl: preview?.small ?? null,
      thumbnailLargeUrl: preview?.large ?? null,
    });
  }

  return result;
}
