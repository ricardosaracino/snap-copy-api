import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { finished } from 'node:stream/promises';
import { seedFile, testStore } from '../../test/database.js';
import { encode, groupId, otherId } from '../../test/groups.js';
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

  function fileId(slug: string) {
    const id = ids.get(slug) ?? randomUUID();
    ids.set(slug, id);
    return id;
  }

  async function indexFile(slug: string, size: number, createdAt = Date.now(), mode: 'standard' | 'secure' = 'standard') {
    seedFile(mode, groupId, fileId(slug), slug, size, createdAt, createdAt + transfers.limits.retention);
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
    'serves %j by slug from its file UUID',
    async (name, displayName) => {
      const slug = encode(name);
      const storageDirectory = await createGroup();
      const contents = Buffer.from('inside storage');
      await fs.writeFile(join(directory, 'outside.txt'), 'outside storage');
      await fs.writeFile(join(root, 'outside.txt'), 'outside UUID directory');
      await fs.writeFile(join(storageDirectory, fileId(slug)), contents);
      await indexFile(slug, contents.length);

      expect(await downloads.listFiles(groupId)).toEqual([
        {
          slug,
          filename: displayName,
          size: contents.length,
          expiresAt: expect.any(String),
          thumbnailUrl: null,
          thumbnailLargeUrl: null,
        },
      ]);
      const file = await downloads.download(groupId, slug);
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
    encode('x'.repeat(192)),
    '../outside.txt',
    '..\\outside.txt',
  ])(
    'rejects malformed encoded name %j even when storage is missing',
    async (slug) => {
      await expect(
        downloads.download(otherId, slug),
      ).rejects.toThrow(
        new BadRequestException('Invalid Base64URL slug'),
      );
      expect(await fs.readdir(directory)).toEqual([]);
    },
  );

  it('rejects an empty UUID instead of accessing the storage root', async () => {
    const slug = encode('sample.txt');
    await fs.mkdir(root);
    await fs.writeFile(join(root, slug), 'root contents');

    await expect(downloads.listFiles('')).rejects.toThrow(
      new BadRequestException('Expected a UUID'),
    );
    await expect(downloads.download('', slug)).rejects.toThrow(
      new BadRequestException('Expected a UUID'),
    );
  });

  it('lists only indexed regular files', async () => {
    const uuid = groupId;
    const storageDirectory = await createGroup();
    const slug = encode('sample.txt');
    await fs.mkdir(join(storageDirectory, encode('folder')), {
      recursive: true,
    });
    await indexFile(slug, 8);
    for (const entryName of [slug, 'legacy.txt', 'A', '_w', 'Zh']) {
      await fs.writeFile(join(storageDirectory, entryName === slug ? fileId(slug) : entryName), 'contents');
    }

    expect(await downloads.listFiles(uuid)).toEqual([
      {
        slug,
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
    const slug = mode === 'secure' ? Buffer.alloc(48).toString('base64url') : encode('photo.png');
    const original = join(layout.directory, fileId(slug));
    const folder = join(layout.thumbs, fileId(slug));
    const preview = join(folder, 'thumbnail.webp');
    await fs.writeFile(original, Buffer.alloc(50));
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(preview, 'preview');

    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const published = new Date(now - manager.storage.retention + 1000);
    await indexFile(slug, 50, published.getTime(), mode);
    clock.mockReturnValue(now + 2000);
    await expect(manager.reader.thumbnail(groupId, slug)).rejects.toThrow('Thumbnail not found');
    expect(fs.lstat).not.toHaveBeenCalledWith(preview);

    clock.mockReturnValue(now);
    vi.mocked(fs.lstat).mockImplementation(async path => {
      if (path === preview) {
        clock.mockReturnValue(now + 2000);
      }
      return filesystem.lstat(path);
    });
    await expect(manager.reader.thumbnail(groupId, slug)).rejects.toThrow('Thumbnail not found');
    expect(fs.lstat).toHaveBeenCalledWith(preview);
  });

  it('omits files that expire while reading preview metadata', async () => {
    const bucket = await createGroup();
    const previews = join(root, '.thumbs', groupId);
    const slug = encode('photo.jpg');
    await fs.writeFile(join(bucket, fileId(slug)), 'original');
    const published = new Date(Date.now() - 3_590_000);
    await indexFile(slug, 8, published.getTime());
    await fs.mkdir(join(previews, fileId(slug)), { recursive: true });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    vi.mocked(fs.lstat).mockImplementation(async path => {
      if (path === join(previews, fileId(slug), 'thumbnail.webp')) {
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
    const names = Array.from({ length: 70 }, (_, i) => encode(`file-${i}`));
    await Promise.all(
      names.map((name) => fs.writeFile(join(bucket, fileId(name)), 'x')),
    );
    for (const name of names) {
      await indexFile(name, 1);
    }
    await fs.mkdir(join(previews, encode('orphan')), { recursive: true });
    for (const name of [names[0], names.at(-1)!]) {
      await fs.mkdir(join(previews, fileId(name)));
      await fs.writeFile(join(previews, fileId(name), 'thumbnail.webp'), 'preview');
    }

    const files = await downloads.listFiles(uuid);

    expect(files).toHaveLength(names.length);
    for (const { slug, thumbnailUrl, thumbnailLargeUrl } of files) {
      expect(thumbnailLargeUrl).toBeNull();
      expect(thumbnailUrl).toBe(
        slug === names[0] || slug === names.at(-1)
          ? `/thumbnail/${groupId}/${slug}`
          : null,
      );
    }
    const checks = vi.mocked(fs.lstat).mock.calls.filter(
      ([path]) => path !== bucket,
    );
    expect(checks).toHaveLength(names.length + 4);
    expect(fs.readdir).toHaveBeenCalledTimes(1);
    expect(fs.readdir).not.toHaveBeenCalledWith(bucket, expect.anything());
    expect(fs.lstat).not.toHaveBeenCalledWith(expect.stringContaining(encode('orphan')));
  });

  it.each([
    {
      description: 'orders and expires files by publication time',
      published: [3000, 1000, 2000],
      expected: ['z-last.txt', 'm-middle.txt', 'a-first.txt'],
    },
    {
      description: 'retains encoded filename order for equal publication times',
      published: [1000, 1000, 1000],
      expected: ['a-first.txt', 'm-middle.txt', 'z-last.txt'],
    },
  ])('$description', async ({ published, expected }) => {
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const uuid = groupId;
    const bucket = await createGroup();
    const filenames = ['a-first.txt', 'z-last.txt', 'm-middle.txt'];
    const times = new Map<string, number>();
    for (const [index, filename] of filenames.entries()) {
      const path = join(bucket, fileId(encode(filename)));
      await fs.writeFile(path, 'content');
      await indexFile(encode(filename), 7, published[index]);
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
          slug: encode(filename),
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
    await fs.writeFile(join(bucket, fileId(encode('file.txt'))), 'content');
    await indexFile(encode('file.txt'), 7, 1001);
    vi.mocked(fs.lstat).mockImplementation(async (path) => {
      const metadata = await filesystem.lstat(path);
      if (path === join(bucket, fileId(encode('file.txt')))) {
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
      const gone = join(bucket, fileId(encode('gone.txt')));
      const retainedSlug = encode('keep.txt');
      await indexFile(encode('gone.txt'), 4);
      await indexFile(retainedSlug, 4);
      await fs.writeFile(gone, 'gone');
      await fs.writeFile(join(bucket, fileId(retainedSlug)), 'keep');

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
          slug: retainedSlug,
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
      await fs.writeFile(join(bucket, fileId(encode('file.txt'))), 'contents');
      await indexFile(encode('file.txt'), 8);
      const failure = Object.assign(new Error('cannot read file metadata'), {
        code,
      });
      vi.mocked(fs.lstat).mockImplementation(async (path) => {
        if (path === join(bucket, fileId(encode('file.txt')))) {
          throw failure;
        }
        return filesystem.lstat(path);
      });

      await expect(downloads.listFiles(uuid)).rejects.toBe(failure);
    },
  );
});
