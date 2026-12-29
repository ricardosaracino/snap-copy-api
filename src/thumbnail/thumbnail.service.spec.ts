import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { fileTypeFromFile } from 'file-type';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { seedFile, testStore } from '../../test/database.js';
import { encode, groupId } from '../../test/groups.js';
import { createTestDirectory, removeTestDirectory } from '../../test/temp-directory.js';
import { removeDirectory } from '../common/file-system.js';
import { previewUrls } from '../common/preview-paths.js';
import { paths } from '../transfer/transfer-paths.js';
import { TransferService } from '../transfer/transfer.service.js';
import { ThumbnailService } from './thumbnail.service.js';
import { VideoFrameService } from './video-frame.service.js';

const metadataStore = testStore();

vi.mock('file-type', { spy: true });
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, mkdir: vi.fn(fs.mkdir), writeFile: vi.fn(fs.writeFile) };
});
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
});

describe('ThumbnailService', () => {
  let root: string;
  let thumbnails: ThumbnailService;
  let manager: TransferService['standard'];

  const fileId = randomUUID();
  const filename = 'photo.png';
  const slug = encode(filename);
  let folder: string;

  function urls() {
    return previewUrls(paths(root, groupId).thumbs, groupId, [{ uuid: fileId, slug }], 'standard');
  }

  async function expectOnlyLargePreview() {
    const previews = await urls();
    expect(previews.get(slug)).toEqual({ small: null, large: `/thumbnail/large/${groupId}/${slug}` });
    await expect(manager.reader.thumbnail(groupId, slug)).rejects.toThrow('Thumbnail not found');
    await expect(manager.reader.thumbnail(groupId, slug, 'large')).resolves.toEqual(Buffer.from('large'));
  }

  async function original() {
    await writeFile(join(paths(root, groupId).directory, fileId), 'original');
    seedFile('standard', groupId, fileId, slug, 8, Date.now(), Date.now() + 60_000);
  }

  beforeEach(async () => {
    root = await createTestDirectory('thumbnail-service');
    folder = join(root, '.thumbs', groupId, fileId);
    const config = new ConfigService({ UPLOAD_DIR: root });
    thumbnails = new ThumbnailService(new VideoFrameService(config));
    manager = new TransferService(config, metadataStore()).standard;
    await manager.create(groupId);
  });

  afterEach(async () => {
    vi.resetAllMocks();
    await removeTestDirectory(root);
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

  it('returns 404 if the source disappears between detection and decoding', async () => {
    vi.mocked(fileTypeFromFile).mockResolvedValueOnce({ ext: 'png', mime: 'image/png' });
    await expect(thumbnails.render(join(root, 'missing'))).rejects.toThrow(NotFoundException);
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

  it('creates private directories and files for both preview sizes', async () => {
    const small = Buffer.from('small');
    const large = Buffer.from('large');
    await thumbnails.publish(folder, { small, large });
    expect(mkdir).toHaveBeenCalledWith(folder, { recursive: true, mode: 0o700 });
    for (const bytes of [small, large]) {
      expect(writeFile).toHaveBeenCalledWith(expect.any(String), bytes, { flag: 'wx', mode: 0o600 });
    }
    expect(await readFile(join(folder, 'thumbnail.webp'))).toEqual(small);
    expect(await readFile(join(folder, 'thumbnail-large.webp'))).toEqual(large);
  });

  it('ignores unfinished preview files and requires an existing original', async () => {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'incomplete.tmp'), 'incomplete');
    const previews = await urls();
    expect(previews.get(slug)).toEqual({ small: null, large: null });
    await thumbnails.publish(folder, {
      small: Buffer.from('small preview'),
      large: Buffer.from('large preview'),
    });
    for (const variant of ['small', 'large'] as const) {
      await expect(manager.reader.thumbnail(groupId, slug, variant)).rejects.toThrow(
        'Thumbnail not found',
      );
    }
    expect(
      (await readdir(folder)).filter((name) => name.endsWith('.tmp')),
    ).toEqual(['incomplete.tmp']);
  });

  it.each([
    ['small', 'thumbnail.webp'],
    ['large', 'thumbnail-large.webp'],
  ] as const)(
    'does not expose a folder at the %s preview path as a thumbnail',
    async (variant, previewFilename) => {
      await original();
      await mkdir(
        join(folder, previewFilename),
        { recursive: true },
      );
      const previews = await urls();
      expect(previews.get(slug)?.[variant]).toBeNull();
      await expect(manager.reader.thumbnail(groupId, slug, variant)).rejects.toThrow(
        'Thumbnail not found',
      );
    },
  );

  it('ignores an empty preview and keeps its nonempty sibling', async () => {
    await original();
    await thumbnails.publish(folder, {
      small: Buffer.alloc(0),
      large: Buffer.from('large'),
    });
    await expectOnlyLargePreview();
  });

  it('omits a hard-linked preview while keeping its independent sibling available', async () => {
    await original();
    await mkdir(folder, { recursive: true });
    const other = join(root, 'other');
    await writeFile(other, 'private');
    await link(other, join(folder, 'thumbnail.webp'));
    await writeFile(join(folder, 'thumbnail-large.webp'), 'large');
    await expectOnlyLargePreview();
  });

  it('never reads, publishes or removes previews through a linked preview root', async () => {
    const target = join(root, 'other');
    const preview = join(target, groupId, fileId, 'thumbnail.webp');
    await original();
    await mkdir(join(target, groupId, fileId), { recursive: true });
    await writeFile(preview, 'keep');
    await symlink(target, join(root, '.thumbs'), 'junction');

    expect(await urls()).toEqual(new Map());
    await expect(manager.reader.thumbnail(groupId, slug)).rejects.toThrow(NotFoundException);
    await expect(thumbnails.publish(folder, {
      small: Buffer.from('small'),
      large: Buffer.from('large'),
    })).rejects.toThrow(NotFoundException);
    await expect(removeDirectory(folder)).rejects.toThrow(NotFoundException);
    expect(await readFile(preview, 'utf8')).toBe('keep');
  });

  it('removes the small preview and temporary files when publishing the large preview fails', async () => {
    // A folder at the large preview path makes its final rename fail.
    await mkdir(join(folder, 'thumbnail-large.webp'), { recursive: true });

    await expect(
      thumbnails.publish(folder, {
        small: Buffer.from('small preview'),
        large: Buffer.from('large preview'),
      }),
    ).rejects.toHaveProperty('code');

    expect(await urls()).toEqual(new Map());
    await expect(readdir(folder)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
