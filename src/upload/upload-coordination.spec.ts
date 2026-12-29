import { ConfigService } from '@nestjs/config';
import { EventEmitter, once } from 'node:events';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { testStore } from '../../test/database.js';
import { encode, groupId } from '../../test/groups.js';
import { createTestDirectory, removeTestDirectory } from '../../test/temp-directory.js';
import { ThumbnailService } from '../thumbnail/thumbnail.service.js';
import { VideoFrameService } from '../thumbnail/video-frame.service.js';
import { TransferService } from '../transfer/transfer.service.js';

const metadataStore = testStore();

describe('upload and preview coordination', () => {
  let root: string;
  let thumbnails: ThumbnailService;
  let uploads: TransferService['standard'];
  const uuid = groupId;
  let auth: string;
  const filename = 'photo.png';
  const slug = encode(filename);
  async function originalPath() {
    return join(root, uuid, (await metadataStore().available('standard', uuid, slug)).uuid);
  }

  beforeEach(async () => {
    root = await createTestDirectory('upload-service');
    const config = new ConfigService({ UPLOAD_DIR: root });
    thumbnails = new ThumbnailService(new VideoFrameService(config));
    uploads = new TransferService(config, metadataStore()).standard;
    auth = 'Bearer ' + (await uploads.create(uuid)).writeToken;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await removeTestDirectory(root);
  });

  function png(background: string) {
    return sharp({ create: { width: 10, height: 10, channels: 3, background } })
      .png()
      .toBuffer();
  }

  function upload(contents: Buffer) {
    return uploads.upload(uuid, auth, store => store(filename, 'original', Readable.from([contents])), thumbnails);
  }

  async function readPreview(variant: 'small' | 'large' = 'small') {
    const data = await uploads.reader.thumbnail(uuid, slug, variant);
    assert(Buffer.isBuffer(data));
    return data;
  }

  it.each([
    ['C:\\folder/part\\notes.txt', 'notes.txt'],
    ['..', 'download'],
    ['résumé 📄.txt', 'résumé 📄.txt'],
  ])('returns the listing name and original slug when uploading %j', async (original, display) => {
    const saved = await uploads.upload(uuid, auth, store =>
      store(original, 'original', Readable.from([Buffer.from('contents')])),
    );
    expect(saved).toMatchObject({ slug: encode(original), filename: display });
    expect(await uploads.reader.listFiles(uuid)).toEqual([saved]);
  });

  it('cleans a rejected upload without removing another staged file', async () => {
    const folder = join(root, '.incoming');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'pending'), 'pending');
    await expect(uploads.upload(uuid, auth, async store => {
      await store(filename, 'original', Readable.from(['rejected']));
      throw new Error('interrupted');
    })).rejects.toThrow('interrupted');
    expect(await readdir(folder)).toEqual(['pending']);
  });

  it('returns 404 if the staged original disappears after rendering', async () => {
    const contents = await png('red');
    await upload(contents);
    const preview = await readPreview();
    vi.spyOn(thumbnails, 'render').mockImplementationOnce(async staged => {
      await rm(staged);
      return null;
    });
    await expect(upload(await png('blue'))).rejects.toMatchObject({ status: 404 });
    expect(contents.equals(await readFile(await originalPath()))).toBe(true);
    expect(preview.equals(await readPreview())).toBe(true);
    expect(await readdir(join(root, '.incoming'))).toEqual([]);
  });

  it('publishes matching originals and previews for concurrent same-name uploads', async () => {
    const first = await png('red');
    const contents = await png('blue');
    await Promise.all([
      upload(first),
      upload(contents),
    ]);
    expect(contents.equals(await readFile(await originalPath()))).toBe(true);
    const previews = await thumbnails.render(await originalPath());
    for (const variant of ['small', 'large'] as const) {
      expect(previews![variant].equals(await readPreview(variant))).toBe(true);
    }
    expect(await readdir(join(root, '.incoming'))).toEqual([]);
  });

  it('waits for pending rendering before deleting, preventing a preview from returning', async () => {
    await upload(await png('red'));
    const replacement = await png('blue');
    const rendering = new EventEmitter();
    const started = once(rendering, 'start');
    const render = thumbnails.render.bind(thumbnails);
    vi.spyOn(thumbnails, 'render').mockImplementationOnce(async (path) => {
      rendering.emit('start');
      await once(rendering, 'resume');
      return render(path);
    });
    const uploading = upload(replacement);
    await started;
    const deleting = uploads.delete(uuid, auth, slug);
    rendering.emit('resume');
    await Promise.all([uploading, deleting]);
    expect(await readdir(join(root, uuid))).toEqual([]);
    expect(await uploads.reader.listFiles(uuid)).toEqual([]);
    expect(await readdir(join(root, '.incoming'))).toEqual([]);
  });

  it('preserves the prior upload on rendering I/O failure, cleans staging, and releases the queue', async () => {
    const contents = await png('red');
    await upload(contents);
    const oldListing = await uploads.reader.listFiles(uuid);
    const oldThumbnail = await readPreview();
    const oldLargeThumbnail = await readPreview('large');
    const failure = Object.assign(new Error('disk error'), { code: 'EIO' });
    vi.spyOn(thumbnails, 'render').mockRejectedValueOnce(failure);
    await expect(
      upload(await png('blue')),
    ).rejects.toBe(failure);
    expect(contents.equals(await readFile(await originalPath()))).toBe(true);
    expect(await uploads.reader.listFiles(uuid)).toEqual(oldListing);
    expect(oldThumbnail.equals(await readPreview())).toBe(true);
    expect(oldLargeThumbnail.equals(await readPreview('large'))).toBe(true);
    expect(await readdir(join(root, '.incoming'))).toEqual([]);
    await uploads.delete(uuid, auth, slug);
    expect(await readdir(join(root, uuid))).toEqual([]);
  });
});
