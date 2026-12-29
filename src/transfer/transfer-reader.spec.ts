import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { finished } from 'node:stream/promises';
import { seedFile, testStore } from '../../test/database.js';
import { groupId, otherId } from '../../test/groups.js';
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

  const ids = new Map<string, string>();

  function fileId(filename: string) {
    const id = ids.get(filename) ?? randomUUID();
    ids.set(filename, id);
    return id;
  }

  async function indexFile(filename: string, size: number, createdAt = Date.now(), mode: 'standard' | 'secure' = 'standard') {
    seedFile(mode, groupId, fileId(filename), filename, size, createdAt, createdAt + transfers.limits.retention);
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
    'serves %j by its file UUID',
    async (name, displayName) => {
      const storageDirectory = await createGroup();
      const contents = Buffer.from('inside storage');
      await fs.writeFile(join(directory, 'outside.txt'), 'outside storage');
      await fs.writeFile(join(root, 'outside.txt'), 'outside UUID directory');
      await fs.writeFile(join(storageDirectory, fileId(name)), contents);
      await indexFile(name, contents.length);

      expect(await downloads.listFiles(groupId)).toEqual([
        {
          uuid: fileId(name),
          filename: displayName,
          size: contents.length,
          expiresAt: expect.any(String),
          thumbnailUrl: null,
          thumbnailLargeUrl: null,
        },
      ]);
      const file = await downloads.download(groupId, fileId(name));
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
    '',
    ' ',
    'sample.txt',
    'c2FtcGxlLnR4dA==',
    'c2FtcGxlLnR4dA\n',
    '8J+ThA',
    'w78/',
    'A',
    '_w',
    'Zh',
    '00000000-0000-1000-8000-000000000001',
    'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
    '../outside.txt',
    '..\\outside.txt',
  ])(
    'rejects malformed file UUID %j even when storage is missing',
    async (fileUuid) => {
      await expect(
        downloads.download(otherId, fileUuid),
      ).rejects.toThrow(
        new BadRequestException('Expected a file UUID'),
      );
      expect(await fs.readdir(directory)).toEqual([]);
    },
  );

  it('rejects an empty UUID instead of accessing the storage root', async () => {
    const fileUuid = randomUUID();
    await fs.mkdir(root);
    await fs.writeFile(join(root, fileUuid), 'root contents');

    await expect(downloads.listFiles('')).rejects.toThrow(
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
    await fs.mkdir(join(storageDirectory, 'folder'), {
      recursive: true,
    });
    await indexFile(filename, 8);
    for (const entryName of [filename, 'legacy.txt', 'A', '_w', 'Zh']) {
      await fs.writeFile(join(storageDirectory, entryName === filename ? fileId(filename) : entryName), 'contents');
    }

    expect(await downloads.listFiles(uuid)).toEqual([
      {
        uuid: fileId(filename),
        filename: 'sample.txt',
        size: 8,
        expiresAt: expect.any(String),
        thumbnailUrl: null,
        thumbnailLargeUrl: null,
      },
    ]);
  });

  it.each(['standard', 'secure'] as const)('skips expired previews and checks expiry again after reading in %s', async mode => {
    const manager = transfers[mode];
    await manager.create(groupId);
    const layout = paths(manager.storage.root, groupId);
    const filename = mode === 'secure' ? Buffer.alloc(48).toString('base64url') : 'photo.png';
    const original = join(layout.directory, fileId(filename));
    const folder = join(layout.thumbs, fileId(filename));
    const preview = join(folder, 'thumbnail.webp');
    await fs.writeFile(original, Buffer.alloc(50));
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(preview, 'preview');

    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const published = new Date(now - manager.storage.retention + 1000);
    await indexFile(filename, 50, published.getTime(), mode);
    clock.mockReturnValue(now + 2000);
    await expect(manager.reader.thumbnail(groupId, fileId(filename))).rejects.toThrow('Thumbnail not found');
    expect(fs.lstat).not.toHaveBeenCalledWith(preview);

    clock.mockReturnValue(now);
    vi.mocked(fs.lstat).mockImplementation(async path => {
      if (path === preview) {
        clock.mockReturnValue(now + 2000);
      }
      return filesystem.lstat(path);
    });
    await expect(manager.reader.thumbnail(groupId, fileId(filename))).rejects.toThrow('Thumbnail not found');
    expect(fs.lstat).toHaveBeenCalledWith(preview);
  });

  it('omits files that expire while reading preview metadata', async () => {
    const bucket = await createGroup();
    const previews = join(root, '.thumbs', groupId);
    const filename = 'photo.jpg';
    await fs.writeFile(join(bucket, fileId(filename)), 'original');
    const published = new Date(Date.now() - 3_590_000);
    await indexFile(filename, 8, published.getTime());
    await fs.mkdir(join(previews, fileId(filename)), { recursive: true });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    vi.mocked(fs.lstat).mockImplementation(async path => {
      if (path === join(previews, fileId(filename), 'thumbnail.webp')) {
        clock.mockReturnValue(Date.now() + 20_000);
      }
      return filesystem.lstat(path);
    });
    expect(await downloads.listFiles(groupId)).toEqual([]);
  });

  it('uses the index without reading the original directory and checks only the two known variants for matching files', async () => {
    const uuid = groupId;
    const bucket = await createGroup();
    const previews = join(root, '.thumbs', uuid);
    const names = Array.from({ length: 70 }, (_, i) => `file-${i}`);
    await Promise.all(
      names.map((name) => fs.writeFile(join(bucket, fileId(name)), 'x')),
    );
    for (const name of names) {
      await indexFile(name, 1);
    }
    await fs.mkdir(join(previews, 'orphan'), { recursive: true });
    for (const name of [names[0], names.at(-1)!]) {
      await fs.mkdir(join(previews, fileId(name)));
      await fs.writeFile(join(previews, fileId(name), 'thumbnail.webp'), 'preview');
    }

    const files = await downloads.listFiles(uuid);

    expect(files).toHaveLength(names.length);
    for (const { uuid: fileUuid, filename, thumbnailUrl, thumbnailLargeUrl } of files) {
      expect(thumbnailLargeUrl).toBeNull();
      expect(thumbnailUrl).toBe(
        filename === names[0] || filename === names.at(-1)
          ? `/thumbnail/${groupId}/${fileUuid}`
          : null,
      );
    }
    const checks = vi.mocked(fs.lstat).mock.calls.filter(
      ([path]) => path !== bucket,
    );
    expect(checks).toHaveLength(names.length + 4);
    expect(fs.readdir).toHaveBeenCalledTimes(1);
    expect(fs.readdir).not.toHaveBeenCalledWith(bucket, expect.anything());
    expect(fs.lstat).not.toHaveBeenCalledWith(expect.stringContaining('orphan'));
  });

  it.each([
    {
      description: 'orders and expires files by publication time',
      published: [3000, 1000, 2000],
      expected: ['z-last.txt', 'm-middle.txt', 'a-first.txt'],
    },
    {
      description: 'retains file UUID order for equal publication times',
      published: [1000, 1000, 1000],
      expected: ['m-middle.txt', 'z-last.txt', 'a-first.txt'],
    },
  ])('$description', async ({ published, expected }) => {
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const uuid = groupId;
    const bucket = await createGroup();
    const filenames = ['a-first.txt', 'z-last.txt', 'm-middle.txt'];
    // Assign IDs in a different order from both the input and the filenames.
    ids.set('a-first.txt', '00000000-0000-4000-8000-000000000003');
    ids.set('z-last.txt', '00000000-0000-4000-8000-000000000002');
    ids.set('m-middle.txt', '00000000-0000-4000-8000-000000000001');
    const times = new Map<string, number>();
    for (const [index, filename] of filenames.entries()) {
      const path = join(bucket, fileId(filename));
      await fs.writeFile(path, 'content');
      await indexFile(filename, 7, published[index]);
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

    expect(await downloads.listFiles(uuid)).toEqual(
      expected.map((filename) => {
        const completedAt = published[filenames.indexOf(filename)];
        return {
          uuid: fileId(filename),
          filename,
          size: 7,
          expiresAt: new Date(completedAt + 3_600_000).toISOString(),
          thumbnailUrl: null,
          thumbnailLargeUrl: null,
        };
      }),
    );
  });

  it('uses the indexed timestamp regardless of filesystem precision', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const uuid = groupId;
    const bucket = await createGroup();
    await fs.writeFile(join(bucket, fileId('file.txt')), 'content');
    await indexFile('file.txt', 7, 1001);
    vi.mocked(fs.lstat).mockImplementation(async (path) => {
      const metadata = await filesystem.lstat(path);
      if (path === join(bucket, fileId('file.txt'))) {
        metadata.birthtimeMs = 0;
        metadata.mtimeMs = 1_000.25;
      }
      return metadata;
    });

    const [file] = await downloads.listFiles(uuid);
    expect(file.expiresAt).toBe('1970-01-01T01:00:01.001Z');
  });

  it.each(['deleted', 'replaced with a directory'])(
    'skips an entry %s between reading the directory and its metadata',
    async (change) => {
      const uuid = groupId;
      const bucket = await createGroup();
      const gone = join(bucket, fileId('gone.txt'));
      const retainedName = 'keep.txt';
      await indexFile('gone.txt', 4);
      await indexFile(retainedName, 4);
      await fs.writeFile(gone, 'gone');
      await fs.writeFile(join(bucket, fileId(retainedName)), 'keep');

      vi.mocked(fs.lstat).mockImplementation(async (path) => {
        if (path === gone) {
          await fs.unlink(gone);
          if (change === 'replaced with a directory') {
            await fs.mkdir(gone);
          }
        }
        return filesystem.lstat(path);
      });

      expect(await downloads.listFiles(uuid)).toEqual([
        {
          uuid: fileId(retainedName),
          filename: 'keep.txt',
          size: 4,
          expiresAt: expect.any(String),
          thumbnailUrl: null,
          thumbnailLargeUrl: null,
        },
      ]);
    },
  );

  it.each(['EACCES', 'EIO'])(
    'propagates %s when reading file sizes',
    async (code) => {
      const uuid = groupId;
      const bucket = await createGroup();
      await fs.writeFile(join(bucket, fileId('file.txt')), 'contents');
      await indexFile('file.txt', 8);
      const failure = Object.assign(new Error('cannot read file metadata'), {
        code,
      });
      vi.mocked(fs.lstat).mockImplementation(async (path) => {
        if (path === join(bucket, fileId('file.txt'))) {
          throw failure;
        }
        return filesystem.lstat(path);
      });

      await expect(downloads.listFiles(uuid)).rejects.toBe(failure);
    },
  );
});
