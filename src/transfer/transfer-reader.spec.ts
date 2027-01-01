import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { finished } from 'node:stream/promises';
import { seedFile, testStore } from '../../test/database.js';
import { groupId, invalidFileUuids, listItem, missingFileUuid, otherId } from '../../test/groups.js';
import { createTestDirectory, removeTestDirectory } from '../../test/temp-directory.js';
import { paths } from './transfer-paths.js';
import type { TransferReader } from './transfer-reader.js';
import { TransferService } from './transfer.service.js';

const metadataStore = testStore();

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: vi.fn(actual.readdir),
    lstat: vi.fn(actual.lstat),
  };
});

const filesystem =
  await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

describe('TransferReader', () => {
  let directory: string;
  let root: string;
  let downloads: TransferReader;
  let transfers: TransferService;

  function indexFile(
    filename: string,
    size: number,
    options: {
      createdAt?: number;
      mode?: 'standard' | 'secure';
      fileUuid?: string;
      thumbnailBytes?: number;
    } = {},
  ) {
    const { mode = 'standard', fileUuid = randomUUID(), createdAt = Date.now() } = options;
    const expiresAt = createdAt + transfers.limits.retention;
    seedFile(mode, groupId, fileUuid, filename, size, createdAt, expiresAt, options.thumbnailBytes);
    return fileUuid;
  }

  async function createGroup() {
    await transfers.standard.create(groupId);
    vi.mocked(fs.lstat).mockClear();
    vi.mocked(fs.readdir).mockClear();
    return join(root, groupId);
  }

  beforeEach(async () => {
    directory = await createTestDirectory('transfer-reader-test');
    root = join(directory, 'uploads');
    vi.stubEnv('UPLOAD_RETENTION_MINUTES', undefined);
    const config = new ConfigService({ UPLOAD_DIR: root, SECURE_UPLOAD_DIR: join(directory, 'secure') });
    transfers = new TransferService(config, metadataStore());
    downloads = transfers.standard.reader;
  });

  afterEach(async () => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await removeTestDirectory(directory);
  });

  it.each([
    ['sample.txt', 'sample.txt'],
    ['résumé 📄.txt', 'résumé 📄.txt'],
    ['.', 'download'],
    ['..', 'download'],
    ['/', 'download'],
    ['../outside.txt', 'outside.txt'],
    ['..\\outside.txt', 'outside.txt'],
    ['C:\\docs/mixed\\résumé 📄.txt', 'résumé 📄.txt'],
    ['nul\0name.txt', 'nul\0name.txt'],
  ])(
    'serves %j by file UUID',
    async (name, displayName) => {
      const storageDirectory = await createGroup();
      const contents = Buffer.from('inside storage');
      await fs.writeFile(join(directory, 'outside.txt'), 'outside storage');
      await fs.writeFile(join(root, 'outside.txt'), 'outside UUID directory');
      const fileUuid = indexFile(name, contents.length);
      await fs.writeFile(join(storageDirectory, fileUuid), contents);

      expect((await downloads.listing(groupId)).files).toEqual([
        listItem(fileUuid, displayName, contents.length),
      ]);
      const file = await downloads.download(groupId, fileUuid);
      const downloaded = await buffer(file.stream);
      await finished(file.stream);

      expect(file.filename).toBe(displayName);
      expect(file.size).toBe(contents.length);
      expect(contents.equals(downloaded)).toBe(true);
      expect(await fs.readFile(join(directory, 'outside.txt'), 'utf8')).toBe(
        'outside storage',
      );
      expect(await fs.readFile(join(root, 'outside.txt'), 'utf8')).toBe(
        'outside UUID directory',
      );
    },
  );

  it.each([
    ...invalidFileUuids,
    '',
    ' ',
    missingFileUuid + '\n',
    ' ' + missingFileUuid,
    '00000000-0000-0000-0000-000000000000',
    missingFileUuid.replace('a', 'g'),
  ])(
    'rejects invalid file UUID %j even when storage is missing',
    async (fileUuid) => {
      await expect(
        downloads.download(otherId, fileUuid),
      ).rejects.toThrow(
        new BadRequestException('Expected a lowercase file UUID v4'),
      );
      expect(await fs.readdir(directory)).toEqual([]);
    },
  );

  it('rejects an empty UUID instead of accessing the storage root', async () => {
    const fileUuid = randomUUID();
    await fs.mkdir(root);
    await fs.writeFile(join(root, fileUuid), 'root contents');

    await expect(downloads.listing('')).rejects.toThrow(
      new BadRequestException('Expected a UUID'),
    );
    await expect(downloads.download('', fileUuid)).rejects.toThrow(
      new BadRequestException('Expected a UUID'),
    );
  });

  it('lists only indexed regular files', async () => {
    const uuid = groupId;
    const storageDirectory = await createGroup();
    const filename = 'sample.txt';
    await fs.mkdir(join(storageDirectory, randomUUID()), {
      recursive: true,
    });
    const fileUuid = indexFile(filename, 8);
    for (const entryName of [fileUuid, randomUUID(), 'unindexed.txt']) {
      await fs.writeFile(join(storageDirectory, entryName), 'contents');
    }

    expect((await downloads.listing(uuid)).files).toEqual([
      listItem(fileUuid, filename, 8),
    ]);
  });

  it.each(['standard', 'secure'] as const)('skips expired previews and checks expiry again after reading in %s', async mode => {
    const manager = transfers[mode];
    await manager.create(groupId);
    const layout = paths(manager.storage.root, groupId);
    const filename = mode === 'secure' ? Buffer.alloc(48).toString('base64url') : 'photo.png';
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const fileUuid = indexFile(filename, 50, {
      mode, createdAt: now - manager.storage.retention + 1000, thumbnailBytes: 7,
    });
    const original = join(layout.directory, fileUuid);
    const folder = join(layout.thumbs, fileUuid);
    const preview = join(folder, 'thumbnail.webp');
    await fs.writeFile(original, Buffer.alloc(50));
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(preview, 'preview');

    clock.mockReturnValue(now + 2000);
    await expect(manager.reader.thumbnail(groupId, fileUuid)).rejects.toThrow('Thumbnail not found');
    expect(fs.lstat).not.toHaveBeenCalledWith(preview);

    clock.mockReturnValue(now);
    vi.mocked(fs.lstat).mockImplementation(async path => {
      if (path === preview) {
        clock.mockReturnValue(now + 2000);
      }
      return filesystem.lstat(path);
    });
    await expect(manager.reader.thumbnail(groupId, fileUuid)).rejects.toThrow('Thumbnail not found');
    expect(fs.lstat).toHaveBeenCalledWith(preview);
  });

  it('omits files that expire while reading preview metadata', async () => {
    const bucket = await createGroup();
    const previews = join(root, '.thumbs', groupId);
    const fileUuid = indexFile('photo.jpg', 8, { createdAt: Date.now() - 3_590_000, thumbnailBytes: 7 });
    await fs.writeFile(join(bucket, fileUuid), 'original');
    await fs.mkdir(join(previews, fileUuid), { recursive: true });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    vi.mocked(fs.lstat).mockImplementation(async path => {
      if (path === join(previews, fileUuid, 'thumbnail.webp')) {
        clock.mockReturnValue(Date.now() + 20_000);
      }
      return filesystem.lstat(path);
    });
    expect((await downloads.listing(groupId)).files).toEqual([]);
  });

  it('checks only indexed preview variants without scanning directories', async () => {
    const uuid = groupId;
    const bucket = await createGroup();
    const previews = join(root, '.thumbs', uuid);
    const fileUuids = Array.from({ length: 70 }, () => randomUUID());
    const withPreviews = new Set<string>([fileUuids[0], fileUuids.at(-1)!]);
    for (const [i, fileUuid] of fileUuids.entries()) {
      indexFile(`file-${i}`, 1, { fileUuid, thumbnailBytes: withPreviews.has(fileUuid) ? 7 : 0 });
    }
    await Promise.all(fileUuids.map(id => fs.writeFile(join(bucket, id), 'x')));
    const orphan = randomUUID();
    await fs.mkdir(join(previews, orphan), { recursive: true });
    for (const id of withPreviews) {
      await fs.mkdir(join(previews, id));
      await fs.writeFile(join(previews, id, 'thumbnail.webp'), 'preview');
    }

    const unindexed = join(previews, fileUuids[1], 'thumbnail.webp');
    await fs.mkdir(join(previews, fileUuids[1]));
    await fs.writeFile(unindexed, 'unpublished');
    const files = (await downloads.listing(uuid)).files;

    expect(fs.lstat).not.toHaveBeenCalledWith(unindexed);
    expect(files).toHaveLength(fileUuids.length);
    for (const { uuid: fileUuid, thumbnailUrl, thumbnailLargeUrl } of files) {
      expect(thumbnailLargeUrl).toBeNull();
      expect(thumbnailUrl).toBe(
        withPreviews.has(fileUuid)
          ? `/thumbnail/${groupId}/${fileUuid}`
          : null,
      );
    }
    const checks = vi.mocked(fs.lstat).mock.calls.filter(
      ([path]) => path !== bucket,
    );
    expect(checks).toHaveLength(fileUuids.length + withPreviews.size);
    expect(fs.readdir).not.toHaveBeenCalled();
    expect(fs.lstat).not.toHaveBeenCalledWith(expect.stringContaining(orphan));
  });

  it.each([
    {
      description: 'orders and expires files by publication time',
      published: [3000, 1000, 2000],
      expected: ['z-last.txt', 'm-middle.txt', 'a-first.txt'],
    },
    {
      description: 'orders by UUID for equal publication times',
      published: [1000, 1000, 1000],
      expected: ['m-middle.txt', 'a-first.txt', 'z-last.txt'],
    },
  ])('$description', async ({ published, expected }) => {
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const uuid = groupId;
    const bucket = await createGroup();
    const filenames = ['a-first.txt', 'z-last.txt', 'm-middle.txt'];
    const fileUuids = [2, 3, 1].map(n => `10000000-0000-4000-8000-00000000000${n}`);
    const times = new Map<string, number>();
    for (const [index, filename] of filenames.entries()) {
      const path = join(bucket, fileUuids[index]);
      await fs.writeFile(path, 'content');
      indexFile(filename, 7, { createdAt: published[index], fileUuid: fileUuids[index] });
      times.set(path, published[index]);
    }
    vi.mocked(fs.lstat).mockImplementation(async (path) => {
      const metadata = await filesystem.lstat(path);
      const completedAt = times.get(String(path));
      if (completedAt !== undefined) {
        metadata.birthtimeMs = 10_000 - completedAt;
        metadata.mtimeMs = 30_000 - completedAt;
        metadata.ctimeMs = 20_000 - completedAt;
      }
      return metadata;
    });

    expect((await downloads.listing(uuid)).files).toEqual(
      expected.map((filename) => {
        const index = filenames.indexOf(filename);
        const deadline = new Date(published[index] + 3_600_000).toISOString();
        return listItem(fileUuids[index], filename, 7, deadline);
      }),
    );
  });

  it('uses the indexed timestamp regardless of filesystem precision', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const uuid = groupId;
    const bucket = await createGroup();
    const original = join(bucket, indexFile('file.txt', 7, { createdAt: 1001 }));
    await fs.writeFile(original, 'content');
    vi.mocked(fs.lstat).mockImplementation(async (path) => {
      const metadata = await filesystem.lstat(path);
      if (path === original) {
        metadata.birthtimeMs = 0;
        metadata.mtimeMs = 1_000.25;
      }
      return metadata;
    });

    const [file] = (await downloads.listing(uuid)).files;
    expect(file.expiresAt).toBe('1970-01-01T01:00:01.001Z');
  });

  it.each(['deleted', 'replaced with a directory'])(
    'skips an entry %s between the database lookup and its filesystem check',
    async (change) => {
      const uuid = groupId;
      const bucket = await createGroup();
      const gone = join(bucket, indexFile('gone.txt', 4));
      const retainedUuid = indexFile('keep.txt', 4);
      await fs.writeFile(gone, 'gone');
      await fs.writeFile(join(bucket, retainedUuid), 'keep');

      vi.mocked(fs.lstat).mockImplementation(async (path) => {
        if (path === gone) {
          await fs.unlink(gone);
          if (change === 'replaced with a directory') {
            await fs.mkdir(gone);
          }
        }
        return filesystem.lstat(path);
      });

      expect((await downloads.listing(uuid)).files).toEqual([
        listItem(retainedUuid, 'keep.txt', 4),
      ]);
    },
  );

  it.each(['EACCES', 'EIO'])(
    'propagates %s when reading file sizes',
    async (code) => {
      const uuid = groupId;
      const bucket = await createGroup();
      const original = join(bucket, indexFile('file.txt', 8));
      await fs.writeFile(original, 'contents');
      const failure = Object.assign(new Error('cannot read file metadata'), {
        code,
      });
      vi.mocked(fs.lstat).mockImplementation(async (path) => {
        if (path === original) {
          throw failure;
        }
        return filesystem.lstat(path);
      });

      await expect(downloads.listing(uuid)).rejects.toBe(failure);
    },
  );
});
