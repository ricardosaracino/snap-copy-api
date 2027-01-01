import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { fileTypeFromFile } from 'file-type';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, mkdir, readdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { seedFile, testStore } from '../../test/database.js';
import { groupId } from '../../test/groups.js';
import { createTestDirectory, removeTestDirectory } from '../../test/temp-directory.js';
import { removeDirectory } from '../common/file-system.js';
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
  let folder: string;

  let authorization: string;

  function publish(small: Buffer, large: Buffer) {
    vi.spyOn(thumbnails, 'render').mockResolvedValueOnce({ small, large });
    return manager.upload(groupId, authorization, store =>
      store(filename, 'original', Readable.from(['original'])), thumbnails);
  }

  async function expectOnlyLargePreview() {
    expect((await manager.reader.listing(groupId)).files).toMatchObject([{
      thumbnailUrl: null,
      thumbnailLargeUrl: `/thumbnail/large/${groupId}/${fileId}`,
    }]);
    await expect(manager.reader.thumbnail(groupId, fileId)).rejects.toThrow('Thumbnail not found');
    await expect(manager.reader.thumbnail(groupId, fileId, 'large')).resolves.toEqual(Buffer.from('large'));
  }

  async function original() {
    await writeFile(join(paths(root, groupId).directory, fileId), 'original');
    seedFile('standard', groupId, fileId, filename, 8, Date.now(), Date.now() + 60_000, 5, 5);
  }

  beforeEach(async () => {
    root = await createTestDirectory('thumbnail-service');
    folder = join(root, '.thumbs', groupId, fileId);
    const config = new ConfigService({ UPLOAD_DIR: root });
    thumbnails = new ThumbnailService(new VideoFrameService(config));
    manager = new TransferService(config, metadataStore()).standard;
    authorization = 'Bearer ' + (await manager.create(groupId)).writeToken;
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
    const saved = await publish(small, large);
    const target = join(root, '.thumbs', groupId, saved.uuid);
    expect(mkdir).toHaveBeenCalledWith(target, { mode: 0o700 });
    for (const [name, bytes] of [['thumbnail.webp', small], ['thumbnail-large.webp', large]] as const) {
      const path = join(target, name);
      expect(writeFile).toHaveBeenCalledWith(path, bytes, { flag: 'wx', mode: 0o600 });
      expect(await readFile(path)).toEqual(bytes);
    }
    expect((await readdir(target)).sort()).toEqual(['thumbnail-large.webp', 'thumbnail.webp']);
  });

  it('does not serve previews for a missing original', async () => {
    await original();
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'thumbnail.webp'), 'small');
    await writeFile(join(folder, 'thumbnail-large.webp'), 'large');
    await unlink(join(root, groupId, fileId));
    expect((await manager.reader.listing(groupId)).files).toEqual([]);
    for (const variant of ['small', 'large'] as const) {
      await expect(manager.reader.thumbnail(groupId, fileId, variant)).rejects.toThrow(
        'Thumbnail not found',
      );
    }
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
      const [entry] = (await manager.reader.listing(groupId)).files;
      expect(variant === 'small' ? entry.thumbnailUrl : entry.thumbnailLargeUrl).toBeNull();
      await expect(manager.reader.thumbnail(groupId, fileId, variant)).rejects.toThrow(
        'Thumbnail not found',
      );
    },
  );

  it('ignores an empty preview and keeps its nonempty sibling', async () => {
    await original();
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'thumbnail.webp'), Buffer.alloc(0));
    await writeFile(join(folder, 'thumbnail-large.webp'), 'large');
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

    expect((await manager.reader.listing(groupId)).files).toMatchObject([
      { thumbnailUrl: null, thumbnailLargeUrl: null },
    ]);
    await expect(manager.reader.thumbnail(groupId, fileId)).rejects.toThrow(NotFoundException);
    await expect(publish(Buffer.from('small'), Buffer.from('large'))).rejects.toThrow(NotFoundException);
    await expect(removeDirectory(folder)).rejects.toThrow(NotFoundException);
    expect(await readFile(preview, 'utf8')).toBe('keep');
  });

  it('rolls back a failed large preview write without disturbing the prior publication', async () => {
    const current = await publish(Buffer.from('small'), Buffer.from('large'));
    const { budget } = manager.storage;
    const used = budget.used;
    const failure = Object.assign(new Error('write failed'), { code: 'EIO' });
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(writeFile).mockImplementation((path, data, options) =>
      typeof path === 'string' && path.endsWith('thumbnail-large.webp')
        ? Promise.reject(failure)
        : fs.writeFile(path, data, options));

    await expect(publish(Buffer.from('new small'), Buffer.from('new large'))).rejects.toBe(failure);
    expect((await manager.reader.listing(groupId)).files).toEqual([current]);
    expect(await readdir(join(root, '.thumbs', groupId))).toEqual([current.uuid]);
    expect(await readdir(join(root, groupId))).toEqual([current.uuid]);
    expect(budget.used).toBe(used);
  });
});
