import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import sharp from 'sharp';
import { ThumbnailService } from './thumbnail.service.js';

describe('ThumbnailService', () => {
  let root: string;
  let thumbnails: ThumbnailService;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'snap-copy-thumbnail-service-'));
    thumbnails = new ThumbnailService(new ConfigService({ UPLOAD_DIR: root }));
  });

  afterEach(async () => {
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
      const data = await thumbnails.render(path);
      expect(data).not.toBeNull();
      expect(await sharp(data!).metadata()).toMatchObject({
        format: 'webp',
        width: 256,
        height: 128,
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
    const data = await thumbnails.render(path);
    expect(await sharp(data!).metadata()).toMatchObject({
      width: 40,
      height: 80,
    });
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
    const data = await thumbnails.render(path);
    const metadata = await sharp(data!).metadata();
    expect(metadata.width).toBe(1);
    expect(metadata.height).toBe(1);
    expect(metadata.pages ?? 1).toBe(1);
    const pixel = await sharp(data!).removeAlpha().raw().toBuffer();
    expect(pixel[0]).toBeGreaterThan(240);
    expect(pixel[2]).toBeLessThan(15);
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
    expect(await thumbnails.url(uuid, encFilename)).toBeNull();
    await thumbnails.publish(uuid, encFilename, Buffer.from('preview'));
    await expect(thumbnails.get(uuid, encFilename)).rejects.toThrow(
      'Thumbnail not found',
    );
    expect(
      (await readdir(directory)).filter((name) => name.endsWith('.tmp')),
    ).toEqual(['incomplete.tmp']);
  });

  it('does not expose a directory at the fixed preview path as a thumbnail', async () => {
    const uuid = 'group';
    const encFilename = Buffer.from('photo.png').toString('base64url');
    const encodedUuid = Buffer.from(uuid).toString('base64url');
    await mkdir(join(root, encodedUuid));
    await writeFile(join(root, encodedUuid, encFilename), 'original');
    await mkdir(
      join(root, '.thumbnails', encodedUuid, encFilename, 'thumbnail.webp'),
      { recursive: true },
    );
    expect(await thumbnails.url(uuid, encFilename)).toBeNull();
    await expect(thumbnails.get(uuid, encFilename)).rejects.toThrow(
      'Thumbnail not found',
    );
  });
});
