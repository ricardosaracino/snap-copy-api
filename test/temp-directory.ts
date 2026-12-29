import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const parent = await fs.realpath(tmpdir());
const created = new Set<string>();

export async function createTestDirectory(label: string) {
  const path = await fs.mkdtemp(join(parent, `snap-copy-${label}-`));
  created.add(path);
  return path;
}

export async function removeTestDirectory(path: string) {
  // Only remove a temporary directory created by this suite, even if a fixture changed paths.
  if (!created.has(path) || dirname(path) !== parent || (await fs.realpath(path)) !== path) {
    throw new Error('Unexpected test directory');
  }
  await fs.rm(path, { recursive: true, force: true });
  created.delete(path);
}
