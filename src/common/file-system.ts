import { NotFoundException } from '@nestjs/common';
import { open } from 'node:fs/promises';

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

export async function openRegularFile(path: string) {
  const file = await open(path, 'r').catch(fileSystemError);
  const metadata = await file.stat().catch(async (error: unknown) => {
    await file.close();
    return fileSystemError(error);
  });
  if (!metadata.isFile()) {
    await file.close();
    throw new NotFoundException('File not found');
  }
  return { file, size: metadata.size };
}

export async function streamRegularFile(path: string) {
  const { file, size } = await openRegularFile(path);
  try {
    return { size, stream: file.createReadStream() };
  } catch (error) {
    await file.close();
    return fileSystemError(error);
  }
}
