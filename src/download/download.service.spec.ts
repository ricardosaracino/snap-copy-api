import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { finished } from 'node:stream/promises';
import { ThumbnailService } from '../thumbnail/thumbnail.service.js';
import { VideoFrameService } from '../thumbnail/video-frame.service.js';
import { DownloadService } from './download.service.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: vi.fn(actual.readdir),
    stat: vi.fn(actual.stat),
  };
});

const filesystem =
  await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

function encode(name: string): string {
  return Buffer.from(name, 'utf8').toString('base64url');
}

describe('DownloadService', () => {
  let directory: string;
  let root: string;
  let downloads: DownloadService;

  beforeEach(async () => {
    directory = await fs.mkdtemp(
      join(tmpdir(), 'snap-copy-download-service-test-'),
    );
    root = join(directory, 'uploads');
    vi.stubEnv('UPLOAD_RETENTION_MINUTES', undefined);
    const config = new ConfigService({ UPLOAD_DIR: root });
    downloads = new DownloadService(
      config,
      new ThumbnailService(config, new VideoFrameService(config)),
    );
  });

  afterEach(async () => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    expect(dirname(directory)).toBe(resolve(tmpdir()));
    await fs.rm(directory, { recursive: true, force: true });
  });

  it.each([
    'sample.txt',
    'résumé 📄.txt',
    '.',
    '..',
    '../outside.txt',
    '..\\outside.txt',
    'nul\0name.txt',
  ])(
    'uses the encoded name %j for both directories and files',
    async (name) => {
      const encFilename = encode(name);
      const storageDirectory = join(root, encFilename);
      const contents = Buffer.from('inside storage');
      await fs.mkdir(storageDirectory, { recursive: true });
      await fs.writeFile(join(directory, 'outside.txt'), 'outside storage');
      await fs.writeFile(join(root, 'outside.txt'), 'outside UUID directory');
      await fs.writeFile(join(storageDirectory, encFilename), contents);

      expect(await downloads.listFiles(name)).toEqual([
        {
          encFilename,
          filename: name,
          size: contents.length,
          expiresAt: expect.any(String),
          thumbnailUrl: null,
          thumbnailLargeUrl: null,
        },
      ]);
      const file = await downloads.getFile(name, encFilename);
      const downloaded = await buffer(file.stream);
      await finished(file.stream);

      expect(file.filename).toBe(name);
      expect(file.size).toBe(contents.length);
      expect(downloaded).toEqual(contents);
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
    '../outside.txt',
    '..\\outside.txt',
  ])(
    'rejects malformed encoded name %j even when storage is missing',
    async (encFilename) => {
      await expect(
        downloads.getFile('missing-uuid', encFilename),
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
      new BadRequestException('Invalid Base64URL storage name'),
    );
    await expect(downloads.getFile('', encFilename)).rejects.toThrow(
      new BadRequestException('Invalid Base64URL storage name'),
    );
  });

  it('lists only regular files with canonical UTF-8 Base64URL names', async () => {
    const uuid = 'arbitrary-uuid';
    const storageDirectory = join(root, encode(uuid));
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

  it('lists multiple batches and only reads relevant preview directories', async () => {
    const uuid = 'mixed group';
    const bucket = join(root, encode(uuid));
    const previews = join(root, '.thumbnails', encode(uuid));
    const names = Array.from({ length: 70 }, (_, i) => encode(`file-${i}`));
    await fs.mkdir(bucket, { recursive: true });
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
          ? `/thumbnail/mixed%20group/${encFilename}`
          : null,
      );
    }
    expect(fs.stat).toHaveBeenCalledTimes(names.length);
    expect(fs.readdir).toHaveBeenCalledTimes(4);
  });

  it.each([
    {
      description: 'orders and expires files by creation time',
      birthtimes: [3000, 1000, 2000],
      expected: ['z-last.txt', 'm-middle.txt', 'a-first.txt'],
    },
    {
      description: 'retains encoded filename order for equal creation times',
      birthtimes: [1000, 1000, 1000],
      expected: ['a-first.txt', 'm-middle.txt', 'z-last.txt'],
    },
  ])('$description', async ({ birthtimes, expected }) => {
    const uuid = 'group';
    const bucket = join(root, encode(uuid));
    const filenames = ['a-first.txt', 'z-last.txt', 'm-middle.txt'];
    const times = new Map<string, number>();
    await fs.mkdir(bucket, { recursive: true });
    for (const [index, filename] of filenames.entries()) {
      const path = join(bucket, encode(filename));
      await fs.writeFile(path, 'content');
      times.set(path, birthtimes[index]);
    }
    vi.mocked(fs.stat).mockImplementation(async (path) => {
      const metadata = await filesystem.stat(path);
      const birthtimeMs = times.get(String(path));
      if (birthtimeMs !== undefined) {
        metadata.birthtimeMs = birthtimeMs;
        metadata.mtimeMs = 10_000 - birthtimeMs;
        metadata.ctimeMs = 20_000 - birthtimeMs;
      }
      return metadata;
    });

    expect(await downloads.listFiles(uuid)).toEqual(
      expected.map((filename) => {
        const createdAt = birthtimes[filenames.indexOf(filename)];
        return {
          encFilename: encode(filename),
          filename,
          size: 7,
          expiresAt: new Date(createdAt + 3_600_000).toISOString(),
          thumbnailUrl: null,
          thumbnailLargeUrl: null,
        };
      }),
    );
  });

  it('uses the first eligible millisecond of the fallback time when creation time is zero', async () => {
    const uuid = 'group';
    const bucket = join(root, encode(uuid));
    await fs.mkdir(bucket, { recursive: true });
    await fs.writeFile(join(bucket, encode('file.txt')), 'content');
    vi.mocked(fs.stat).mockImplementationOnce(async (path) => {
      const metadata = await filesystem.stat(path);
      metadata.birthtimeMs = 0;
      metadata.mtimeMs = 1_000.25;
      return metadata;
    });

    const [file] = await downloads.listFiles(uuid);
    expect(file.expiresAt).toBe('1970-01-01T01:00:01.001Z');
  });

  it.each(['deleted', 'replaced with a directory'])(
    'skips an entry %s between reading the directory and its metadata',
    async (change) => {
      const uuid = 'group';
      const bucket = join(root, encode(uuid));
      const gone = join(bucket, encode('gone.txt'));
      const retainedEncFilename = encode('keep.txt');
      await fs.mkdir(bucket, { recursive: true });
      await fs.writeFile(gone, 'gone');
      await fs.writeFile(join(bucket, retainedEncFilename), 'keep');

      vi.mocked(fs.stat).mockImplementation(async (path) => {
        if (path === gone) {
          await fs.unlink(gone);
          if (change === 'replaced with a directory') {
            await fs.mkdir(gone);
          }
        }
        return filesystem.stat(path);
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
      const uuid = 'group';
      const bucket = join(root, encode(uuid));
      await fs.mkdir(bucket, { recursive: true });
      await fs.writeFile(join(bucket, encode('file.txt')), 'contents');
      const failure = Object.assign(new Error('cannot read file metadata'), {
        code,
      });
      vi.mocked(fs.stat).mockRejectedValueOnce(failure);

      await expect(downloads.listFiles(uuid)).rejects.toBe(failure);
    },
  );
});
