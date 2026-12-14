import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { fileTypeFromFile } from 'file-type';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import sharp from 'sharp';
import { ThumbnailService } from './thumbnail.service.js';
import { VideoFrameService } from './video-frame.service.js';

vi.mock('file-type', { spy: true });
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
});

describe('ThumbnailService', () => {
  let root: string;
  let thumbnails: ThumbnailService;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'snap-copy-thumbnail-service-'));
    const config = new ConfigService({ UPLOAD_DIR: root });
    thumbnails = new ThumbnailService(config, new VideoFrameService(config));
  });

  afterEach(async () => {
    vi.resetAllMocks();
    expect(dirname(root)).toBe(resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
  });

  it.each(['png', 'jpeg', 'webp', 'gif'] as const)(
    'recognizes %s bytes without an extension and preserves aspect ratio',
    async (format) => {
      const input = await sharp({
        create: { width: 800, height: 400, channels: 3, background: 'red' },
      })
        .toFormat(format)
        .toBuffer();
      const path = join(root, 'input');
      await writeFile(path, input);
      const previews = await thumbnails.render(path);
      expect(previews).not.toBeNull();
      expect(await sharp(previews!.small).metadata()).toMatchObject({
        format: 'webp',
        width: 256,
        height: 128,
      });
      expect(await sharp(previews!.large).metadata()).toMatchObject({
        format: 'webp',
        width: 768,
        height: 384,
      });
    },
  );

  it.each([
    { width: 1200, height: 1200, small: [256, 256], large: [768, 768] },
    { width: 400, height: 800, small: [128, 256], large: [384, 768] },
    { width: 320, height: 160, small: [256, 128], large: [320, 160] },
  ])(
    'fits a $width by $height image within both limits',
    async ({ width, height, small, large }) => {
      const path = join(root, 'input');
      await sharp({ create: { width, height, channels: 3, background: 'red' } })
        .png()
        .toFile(path);
      const previews = await thumbnails.render(path);
      expect(await sharp(previews!.small).metadata()).toMatchObject({
        width: small[0],
        height: small[1],
      });
      expect(await sharp(previews!.large).metadata()).toMatchObject({
        width: large[0],
        height: large[1],
      });
    },
  );

  it('corrects EXIF orientation and does not enlarge small images', async () => {
    const input = await sharp({
      create: { width: 80, height: 40, channels: 3, background: 'red' },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const path = join(root, 'input');
    await writeFile(path, input);
    const previews = await thumbnails.render(path);
    for (const data of Object.values(previews!)) {
      expect(await sharp(data).metadata()).toMatchObject({
        width: 40,
        height: 80,
      });
    }
  });

  it('uses only the first animation frame', async () => {
    const red = Buffer.from([255, 0, 0]);
    const blue = Buffer.from([0, 0, 255]);
    const input = await sharp(Buffer.concat([red, blue]), {
      raw: { width: 1, height: 2, channels: 3, pageHeight: 1 },
    })
      .gif({ delay: [100, 100], loop: 0 })
      .toBuffer();
    expect((await sharp(input).metadata()).pages).toBe(2);
    const path = join(root, 'animated');
    await writeFile(path, input);
    const previews = await thumbnails.render(path);
    for (const data of Object.values(previews!)) {
      const metadata = await sharp(data).metadata();
      expect(metadata.width).toBe(1);
      expect(metadata.height).toBe(1);
      expect(metadata.pages ?? 1).toBe(1);
      const pixel = await sharp(data).removeAlpha().raw().toBuffer();
      expect(pixel[0]).toBeGreaterThan(240);
      expect(pixel[2]).toBeLessThan(15);
    }
  });

  it.each([
    Buffer.from('not an image'),
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
    ),
    Buffer.from('89504e470d0a1a0a00000000626164', 'hex'),
    Buffer.from('ffd8ff000000000000000000', 'hex'),
  ])('skips unsupported or corrupt input %#', async (input) => {
    const path = join(root, 'input');
    await writeFile(path, input);
    expect(await thumbnails.render(path)).toBeNull();
  });

  it('reports missing source files instead of treating them as corrupt images', async () => {
    await expect(thumbnails.render(join(root, 'missing'))).rejects.toThrow(
      NotFoundException,
    );
  });

  it('skips malformed content but propagates storage errors during detection', async () => {
    const detect = vi.mocked(fileTypeFromFile);
    detect.mockRejectedValueOnce(new Error('End of stream'));
    expect(await thumbnails.render('malformed')).toBeNull();

    const failure = Object.assign(new Error('disk failure'), { code: 'EIO' });
    detect.mockRejectedValueOnce(failure);
    await expect(thumbnails.render('unreadable')).rejects.toBe(failure);
  });

  it('shares a single input stream across both WebP sizes', async () => {
    const path = join(root, 'input');
    await sharp({
      create: { width: 800, height: 400, channels: 3, background: 'red' },
    })
      .png()
      .toFile(path);
    const previews = await thumbnails.render(path);
    expect(createReadStream).toHaveBeenCalledExactlyOnceWith(path);
    expect(previews?.small).toBeInstanceOf(Buffer);
    expect(previews?.large).toBeInstanceOf(Buffer);
  });

  it('ignores unfinished preview files and requires an existing original', async () => {
    const uuid = 'group';
    const encFilename = Buffer.from('photo.png').toString('base64url');
    const directory = join(
      root,
      '.thumbnails',
      Buffer.from(uuid).toString('base64url'),
      encFilename,
    );
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'incomplete.tmp'), 'incomplete');
    const urls = await thumbnails.listUrls(uuid, [encFilename]);
    expect(urls.get(encFilename)).toEqual({ small: null, large: null });
    await thumbnails.publish(uuid, encFilename, {
      small: Buffer.from('small preview'),
      large: Buffer.from('large preview'),
    });
    for (const variant of ['small', 'large'] as const) {
      await expect(thumbnails.get(uuid, encFilename, variant)).rejects.toThrow(
        'Thumbnail not found',
      );
    }
    expect(
      (await readdir(directory)).filter((name) => name.endsWith('.tmp')),
    ).toEqual(['incomplete.tmp']);
  });

  it.each([
    ['small', 'thumbnail.webp'],
    ['large', 'thumbnail-large.webp'],
  ] as const)(
    'does not expose a directory at the %s preview path as a thumbnail',
    async (variant, previewFilename) => {
      const uuid = 'group';
      const encFilename = Buffer.from('photo.png').toString('base64url');
      const encodedUuid = Buffer.from(uuid).toString('base64url');
      await mkdir(join(root, encodedUuid));
      await writeFile(join(root, encodedUuid, encFilename), 'original');
      await mkdir(
        join(root, '.thumbnails', encodedUuid, encFilename, previewFilename),
        { recursive: true },
      );
      const urls = await thumbnails.listUrls(uuid, [encFilename]);
      expect(urls.get(encFilename)?.[variant]).toBeNull();
      await expect(thumbnails.get(uuid, encFilename, variant)).rejects.toThrow(
        'Thumbnail not found',
      );
    },
  );

  it('removes the small preview and temporary files when publishing the large preview fails', async () => {
    const uuid = 'group';
    const encFilename = Buffer.from('photo.png').toString('base64url');
    const directory = join(
      root,
      '.thumbnails',
      Buffer.from(uuid).toString('base64url'),
      encFilename,
    );
    // A directory at the large preview path makes its final rename fail.
    await mkdir(join(directory, 'thumbnail-large.webp'), { recursive: true });

    await expect(
      thumbnails.publish(uuid, encFilename, {
        small: Buffer.from('small preview'),
        large: Buffer.from('large preview'),
      }),
    ).rejects.toHaveProperty('code');

    expect(await thumbnails.listUrls(uuid, [encFilename])).toEqual(new Map());
    await expect(readdir(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
