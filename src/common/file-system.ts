import { NotFoundException } from '@nestjs/common';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rm } from 'node:fs/promises';
import { dirname, relative } from 'node:path';
import type { ZodType } from 'zod';

export const FILE_CONCURRENCY = 64;

export const PRIVATE_DIRECTORY_MODE = 0o700;

export const PRIVATE_FILE_MODE = 0o600;

// A free worker can start the next item without waiting for a slower sibling.
export async function forEachConcurrent<T>(
  entries: readonly T[],
  visit: (entry: T) => Promise<void>,
  limit = FILE_CONCURRENCY,
): Promise<void> {

  let next = 0;

  async function worker() {

    try {

      while (next < entries.length) {
        await visit(entries[next++]);
      }

    } catch (error) {

      // Stop scheduling and let in-flight work finish before returning the error.
      next = entries.length;

      throw error;
    }
  }

  const workers = Array.from({ length: Math.min(limit, entries.length) }, worker);

  for (const result of await Promise.allSettled(workers)) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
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

  // O_NOFOLLOW reports ELOOP if a link replaces a file after lstat.
  if (isMissing(error) || (error instanceof Error && 'code' in error && error.code === 'ELOOP')) {
    throw new NotFoundException('File not found');
  }

  throw error;
}

// An ordinary directory may still have a symlink or junction in its parent path.
export async function isRealPath(path: string): Promise<boolean> {

  const actual = await realpath(path).catch(ignoreMissing);

  return actual !== undefined && relative(path, actual) === '';
}

export async function readDirectory(path: string) {

  if (!(await isRealPath(path))) {
    return [];
  }

  return (await readdir(path, { withFileTypes: true }).catch(ignoreMissing)) ?? [];
}

export async function directoryExists(path: string): Promise<boolean> {

  const info = await lstat(path).catch(ignoreMissing);

  if (!info) {
    return false;
  }

  if (!info.isDirectory() || info.isSymbolicLink() || !(await isRealPath(path))) {
    throw new NotFoundException('File not found');
  }

  return true;
}

export async function requireDirectory(path: string): Promise<void> {

  if (!(await directoryExists(path))) {
    throw new NotFoundException('File not found');
  }
}

// Check the closest existing parent even when a storage root is missing.
async function existingDirectory(path: string): Promise<string> {

  while (!(await directoryExists(path))) {
    const parent = dirname(path);

    if (parent === path) {
      throw new NotFoundException('File not found');
    }

    path = parent;
  }

  return path;
}

export async function checkRoot(path: string): Promise<void> {

  try {

    await existingDirectory(path);

  } catch (error) {

    if (error instanceof NotFoundException) {
      throw new Error('Storage roots must be real directories without links or junctions');
    }

    throw error;
  }
}

export async function ensureDirectory(path: string): Promise<void> {

  if ((await existingDirectory(path)) === path) {
    return;
  }

  await mkdir(path, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });

  await requireDirectory(path);
}

export async function removeDirectory(path: string): Promise<boolean> {

  if (!(await directoryExists(path))) {
    return false;
  }

  await rm(path, { recursive: true, force: true });

  return true;
}

function isSingleFile(info: Stats): boolean {

  return info.isFile() && info.nlink === 1;
}

// Listings skip unsafe entries. Direct access and writes must reject them.
export async function listedFile(path: string) {

  const info = await lstat(path).catch(ignoreMissing);

  return info && isSingleFile(info) ? info : undefined;
}

export async function regularFile(path: string, limit = Infinity, minimum = 0) {

  const info = await lstat(path).catch(ignoreMissing);

  if (info && (!isSingleFile(info) || info.size < minimum || info.size > limit)) {
    throw new NotFoundException('File not found');
  }

  return info;
}

export async function requireFile(path: string, limit = Infinity, minimum = 0) {

  await requireDirectory(dirname(path));

  const info = await regularFile(path, limit, minimum);

  if (!info) {
    throw new NotFoundException('File not found');
  }

  return info;
}

// Check before opening (avoid pipes/devices) and verify the opened handle's identity.
async function openRegularFile(path: string, limit: number, minimum = 0) {

  await requireDirectory(dirname(path));

  const info = await regularFile(path, limit, minimum);

  if (!info) {
    return undefined;
  }

  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(
    fileSystemError,
  );

  try {

    const opened = await file.stat();

    if (
      !isSingleFile(opened) ||
      opened.dev !== info.dev ||
      opened.ino !== info.ino ||
      opened.size !== info.size
    ) {
      throw new NotFoundException('File not found');
    }

    return { file, size: opened.size, mtimeMs: opened.mtimeMs };

  } catch (error) {

    await file.close();

    fileSystemError(error);
  }
}

export async function readRegularFile(path: string, limit = Infinity) {

  const opened = await openRegularFile(path, limit);

  if (!opened) {
    return undefined;
  }

  try {

    return await opened.file.readFile();

  } finally {

    await opened.file.close();
  }
}

// Missing metadata can be valid during upload. Corrupt records must never expose parser details.
export async function readStoredJson<T>(path: string, limit: number, schema: ZodType<T>) {

  const bytes = await readRegularFile(path, limit);

  if (!bytes) {
    return undefined;
  }

  try {

    const value = schema.parse(JSON.parse(bytes.toString('utf8')));

    return { value, size: bytes.length };

  } catch {

    throw new NotFoundException();
  }
}

export async function streamRegularFile(path: string, minimum = 0) {

  const opened = await openRegularFile(path, Infinity, minimum);

  if (!opened) {
    throw new NotFoundException('File not found');
  }

  try {

    return { size: opened.size, mtimeMs: opened.mtimeMs, stream: opened.file.createReadStream() };

  } catch (error) {

    await opened.file.close();
    fileSystemError(error);
  }
}
