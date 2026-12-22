import { join } from 'node:path';
import { forEachConcurrent, listedFile, readDirectory } from './file-system.js';
import type { FileResponse } from './file.dto.js';
import type { ThumbnailUrls } from './preview-paths.js';
import { fileExpiryMs } from './upload-retention.js';

interface StoredFile extends Pick<FileResponse, 'slug' | 'filename' | 'size'> {
  expiresAt: number;
}

interface ListingOptions {
  decode: (slug: string) => string | undefined;
  previews: (slugs: string[]) => Promise<Map<string, ThumbnailUrls>>;
  minimumBytes: number;
}

export function fileResponse(file: StoredFile, preview?: ThumbnailUrls): FileResponse {

  return {
    ...file,
    expiresAt: new Date(file.expiresAt).toISOString(),
    thumbnailUrl: preview?.small ?? null,
    thumbnailLargeUrl: preview?.large ?? null,
  };
}

export async function listTransferFiles(
  directory: string,
  retentionMs: number,
  { decode, previews, minimumBytes }: ListingOptions,
): Promise<FileResponse[]> {

  const entries = await readDirectory(directory);

  const files: StoredFile[] = [];

  const started = Date.now();

  await forEachConcurrent(entries, async (entry) => {

    if (!entry.isFile()) {
      return;
    }

    const slug = entry.name;

    const filename = decode(slug);

    if (filename === undefined) {
      return;
    }

    const metadata = await listedFile(join(directory, slug));

    if (!metadata || metadata.size < minimumBytes) {
      return;
    }

    const expiresAt = fileExpiryMs(metadata, retentionMs);

    if (expiresAt > started) {
      files.push({ slug, filename, size: metadata.size, expiresAt });
    }
  });

  if (!files.length) {
    return [];
  }

  files.sort((a, b) => {

    if (a.expiresAt !== b.expiresAt) {
      return a.expiresAt - b.expiresAt;
    }

    if (a.slug === b.slug) {
      return 0;
    }

    return a.slug < b.slug ? -1 : 1;
  });

  const urls = await previews(files.map((file) => file.slug));

  // A file can expire while the preview directory is being checked.
  const now = Date.now();

  const result: FileResponse[] = [];

  for (const file of files) {
    if (file.expiresAt > now) {
      result.push(fileResponse(file, urls.get(file.slug)));
    }
  }

  return result;
}
