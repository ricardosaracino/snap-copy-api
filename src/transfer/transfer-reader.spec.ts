import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { finished } from 'node:stream/promises';
import { groupId, otherId } from '../../test/groups.js';
import { paths } from './transfer-paths.js';
import type { TransferReader } from './transfer-reader.js';
import { TransferService } from './transfer.service.js';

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

function encode(name: string): string {
  return Buffer.from(name, 'utf8').toString('base64url');
}

describe('TransferReader', () => {
  let directory: string;
  let root: string;
  let downloads: TransferReader;
  let transfers: TransferService;

  async function createGroup() {
    await transfers.standard.create(groupId);
    vi.mocked(fs.lstat).mockClear();
    vi.mocked(fs.readdir).mockClear();
    return join(root, encode(groupId));
  }

  beforeEach(async () => {
    directory = await fs.mkdtemp(
      join(tmpdir(), 'snap-copy-transfer-reader-test-'),
    );
    root = join(directory, 'uploads');
    vi.stubEnv('UPLOAD_RETENTION_MINUTES', undefined);
    const config = new ConfigService({ UPLOAD_DIR: root, SECURE_UPLOAD_DIR: join(directory, 'secure') });
    transfers = new TransferService(config);
    downloads = transfers.standard.reader;
  });

  afterEach(async () => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    expect(dirname(directory)).toBe(resolve(tmpdir()));
    await fs.rm(directory, { recursive: true, force: true });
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
    'keeps the encoded name %j under its UUID directory',
    async (name, displayName) => {
      const encFilename = encode(name);
      const storageDirectory = await createGroup();
      const contents = Buffer.from('inside storage');
      await fs.writeFile(join(directory, 'outside.txt'), 'outside storage');
      await fs.writeFile(join(root, 'outside.txt'), 'outside UUID directory');
      await fs.writeFile(join(storageDirectory, encFilename), contents);

      expect(await downloads.listFiles(groupId)).toEqual([
        {
          encFilename,
          filename: displayName,
          size: contents.length,
          expiresAt: expect.any(String),
          thumbnailUrl: null,
          thumbnailLargeUrl: null,
        },
      ]);
      const file = await downloads.download(groupId, encFilename);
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
    async (encFilename) => {
      await expect(
        downloads.download(otherId, encFilename),
      ).rejects.toThrow(
        new BadRequestException('Invalid Base64URL encFilename'),
      );
      expect(await fs.readdir(directory)).toEqual([]);
    },
  );

  it('rejects an empty UUID instead of accessing the storage root', async () => {
    const encFilename = encode('sample.txt');
    await fs.mkdir(root);
    await fs.writeFile(join(root, encFilename), 'root contents');

    await expect(downloads.listFiles('')).rejects.toThrow(
      new BadRequestException('Expected a UUID'),
    );
    await expect(downloads.download('', encFilename)).rejects.toThrow(
      new BadRequestException('Expected a UUID'),
    );
  });

  it('lists only regular files with canonical UTF-8 Base64URL names', async () => {
    const uuid = groupId;
    const storageDirectory = await createGroup();
    const encFilename = encode('sample.txt');
    await fs.mkdir(join(storageDirectory, encode('folder')), {
      recursive: true,
    });
    for (const entryName of [encFilename, 'legacy.txt', 'A', '_w', 'Zh']) {
      await fs.writeFile(join(storageDirectory, entryName), 'contents');
    }

    expect(await downloads.listFiles(uuid)).toEqual([
      {
        encFilename,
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
    const encFilename = mode === 'secure' ? Buffer.alloc(48).toString('base64url') : encode('photo.png');
    const original = join(layout.directory, encFilename);
    const folder = join(layout.thumbs, encFilename);
    const preview = join(folder, 'thumbnail.webp');
    await fs.writeFile(original, Buffer.alloc(50));
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(preview, 'preview');

    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const published = new Date(now - manager.storage.retention + 1000);
    await fs.utimes(original, published, published);
    clock.mockReturnValue(now + 2000);
    await expect(manager.reader.thumbnail(groupId, encFilename)).rejects.toThrow('Thumbnail not found');
    expect(fs.lstat).not.toHaveBeenCalledWith(preview);

    clock.mockReturnValue(now);
    vi.mocked(fs.lstat).mockImplementation(async path => {
      if (path === preview) {
        clock.mockReturnValue(now + 2000);
      }
      return filesystem.lstat(path);
    });
    await expect(manager.reader.thumbnail(groupId, encFilename)).rejects.toThrow('Thumbnail not found');
    expect(fs.lstat).toHaveBeenCalledWith(preview);
  });

  it('omits files that expire while reading preview metadata', async () => {
    const bucket = await createGroup();
    const previews = join(root, '.thumbs', encode(groupId));
    const token = encode('photo.jpg');
    await fs.writeFile(join(bucket, token), 'original');
    const published = new Date(Date.now() - 3_590_000);
    await fs.utimes(join(bucket, token), published, published);
    await fs.mkdir(join(previews, token), { recursive: true });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    vi.mocked(fs.lstat).mockImplementation(async path => {
      if (path === join(previews, token, 'thumbnail.webp')) {
        clock.mockReturnValue(Date.now() + 20_000);
      }
      return filesystem.lstat(path);
    });
    expect(await downloads.listFiles(groupId)).toEqual([]);
  });

  it('reads each group once and checks only the two known variants for matching files', async () => {
    const uuid = groupId;
    const bucket = await createGroup();
    const previews = join(root, '.thumbs', encode(uuid));
    const names = Array.from({ length: 70 }, (_, i) => encode(`file-${i}`));
    await Promise.all(
      names.map((name) => fs.writeFile(join(bucket, name), 'x')),
    );
    await fs.mkdir(join(previews, encode('orphan')), { recursive: true });
    for (const name of [names[0], names.at(-1)!]) {
      await fs.mkdir(join(previews, name));
      await fs.writeFile(join(previews, name, 'thumbnail.webp'), 'preview');
    }

    const files = await downloads.listFiles(uuid);

    expect(files).toHaveLength(names.length);
    for (const { encFilename, thumbnailUrl, thumbnailLargeUrl } of files) {
      expect(thumbnailLargeUrl).toBeNull();
      expect(thumbnailUrl).toBe(
        encFilename === names[0] || encFilename === names.at(-1)
          ? `/thumbnail/${groupId}/${encFilename}`
          : null,
      );
    }
    const checks = vi.mocked(fs.lstat).mock.calls.filter(
      ([path]) => path !== bucket && path !== join(bucket, 'access.json'),
    );
    expect(checks).toHaveLength(names.length + 4);
    expect(fs.readdir).toHaveBeenCalledTimes(2);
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
      const path = join(bucket, encode(filename));
      await fs.writeFile(path, 'content');
      times.set(path, published[index]);
    }
    vi.mocked(fs.lstat).mockImplementation(async (path) => {
      const metadata = await filesystem.lstat(path);
      const completedAt = times.get(String(path));
      if (completedAt !== undefined) {
        metadata.birthtimeMs = 10_000 - completedAt;
        metadata.mtimeMs = completedAt;
        metadata.ctimeMs = 20_000 - completedAt;
      }
      return metadata;
    });

    expect(await downloads.listFiles(uuid)).toEqual(
      expected.map((filename) => {
        const completedAt = published[filenames.indexOf(filename)];
        return {
          encFilename: encode(filename),
          filename,
          size: 7,
          expiresAt: new Date(completedAt + 3_600_000).toISOString(),
          thumbnailUrl: null,
          thumbnailLargeUrl: null,
        };
      }),
    );
  });

  it('rounds fractional publication timestamps up to the first expired millisecond', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const uuid = groupId;
    const bucket = await createGroup();
    await fs.writeFile(join(bucket, encode('file.txt')), 'content');
    vi.mocked(fs.lstat).mockImplementation(async (path) => {
      const metadata = await filesystem.lstat(path);
      if (path === join(bucket, encode('file.txt'))) {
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
      const gone = join(bucket, encode('gone.txt'));
      const retainedEncFilename = encode('keep.txt');
      await fs.writeFile(gone, 'gone');
      await fs.writeFile(join(bucket, retainedEncFilename), 'keep');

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
          encFilename: retainedEncFilename,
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
      await fs.writeFile(join(bucket, encode('file.txt')), 'contents');
      const failure = Object.assign(new Error('cannot read file metadata'), {
        code,
      });
      vi.mocked(fs.lstat).mockImplementation(async (path) => {
        if (path === join(bucket, encode('file.txt'))) {
          throw failure;
        }
        return filesystem.lstat(path);
      });

      await expect(downloads.listFiles(uuid)).rejects.toBe(failure);
    },
  );
});
