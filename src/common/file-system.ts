import { NotFoundException } from '@nestjs/common';

import { open } from 'node:fs/promises';

// Keep large listings from queuing every filesystem operation at once.
const BATCH_SIZE = 64;

export async function forEachInBatches<T>(
  entries: readonly T[],
  visit: (entry: T) => Promise<void>,
): Promise<void> {

  for (let start = 0; start < entries.length; start += BATCH_SIZE) {
    await Promise.all(entries.slice(start, start + BATCH_SIZE).map(visit));
  }
}

export function isMissing(error: unknown): boolean {

  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

export function ignoreMissing(error: unknown): undefined {

  if (!isMissing(error)) {
    throw error;
  }

  return undefined;
}

export function fileSystemError(error: unknown): never {

  if (isMissing(error)) {
    throw new NotFoundException('File not found');
  }

  throw error;
}

export async function streamRegularFile(path: string) {

  const file = await open(path, 'r').catch(fileSystemError);

  try {

    const metadata = await file.stat();

    if (metadata.isFile()) {
      return { size: metadata.size, stream: file.createReadStream() };
    }

  } catch (error) {

    await file.close();

    fileSystemError(error);
  }

  await file.close();

  throw new NotFoundException('File not found');
}
