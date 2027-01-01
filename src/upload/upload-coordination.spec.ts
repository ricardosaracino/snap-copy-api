import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { testStore } from '../../test/database.js';
import { groupId, uuidV4 } from '../../test/groups.js';
import { png } from '../../test/preview.js';
import { createTestDirectory, removeTestDirectory } from '../../test/temp-directory.js';
import { ThumbnailService } from '../thumbnail/thumbnail.service.js';
import { VideoFrameService } from '../thumbnail/video-frame.service.js';
import { TransferService } from '../transfer/transfer.service.js';

vi.mock('node:crypto', async importOriginal => {
  const crypto = await importOriginal<typeof import('node:crypto')>();
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) };
});

const metadataStore = testStore();

describe('upload and preview coordination', () => {
  let root: string;
  let thumbnails: ThumbnailService;
  let uploads: TransferService['standard'];
  const uuid = groupId;
  let auth: string;
  const filename = 'photo.png';
  let fileUuid: string;

  function originalPath() {
    return join(root, uuid, fileUuid);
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

  async function upload(contents: Buffer) {
    const saved = await uploads.upload(uuid, auth, store =>
      store(filename, 'original', Readable.from([contents])), thumbnails);
    fileUuid = saved.uuid;
    return saved;
  }

  async function readPreview(variant: 'small' | 'large' = 'small') {
    const data = await uploads.reader.thumbnail(uuid, fileUuid, variant);
    assert(Buffer.isBuffer(data));
    return data;
  }

  it.each([
    ['C:\\folder/part\\notes.txt', 'notes.txt'],
    ['..', 'download'],
    ['résumé 📄.txt', 'résumé 📄.txt'],
  ])('returns the listing name and file UUID when uploading %j', async (original, display) => {
    const saved = await uploads.upload(uuid, auth, store =>
      store(original, 'original', Readable.from([Buffer.from('contents')])),
    );
    expect(saved).toMatchObject({ uuid: expect.stringMatching(uuidV4), filename: display });
    expect((await uploads.reader.listing(uuid)).files).toEqual([saved]);
  });

  it('matches exact stored names even when display names coincide', async () => {
    const save = (name: string) => uploads.upload(uuid, auth, store =>
      store(name, 'original', Readable.from(['file'])));
    const first = await save('one/file.txt');
    const second = await save('two/file.txt');
    const third = await save('two/File.txt');
    const replacement = await save('one/file.txt');
    expect(replacement.uuid).not.toBe(first.uuid);
    expect(replacement.filename).toBe(second.filename);
    const files = (await uploads.reader.listing(uuid)).files;
    expect(files).toHaveLength(3);
    expect(files).toEqual(expect.arrayContaining([second, third, replacement]));
    await expect(uploads.reader.download(uuid, first.uuid)).rejects.toMatchObject({ status: 404 });
  });

  it('leaves an occupied staging path intact and releases the failed upload allowance', async () => {
    const folder = join(root, '.incoming');
    const occupied = randomUUID();
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, occupied), 'pending');
    const { budget } = uploads.storage;
    const used = budget.used;

    vi.mocked(randomUUID).mockReturnValueOnce(occupied);
    await expect(upload(Buffer.from('rejected'))).rejects.toMatchObject({ code: 'EEXIST' });

    expect(budget.used).toBe(used);
    expect(await readFile(join(folder, occupied), 'utf8')).toBe('pending');
    await expect(upload(Buffer.from('next'))).resolves.toMatchObject({ size: 4 });
    expect(await readdir(folder)).toEqual([occupied]);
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
    expect(contents.equals(await readFile(originalPath()))).toBe(true);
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
    expect(contents.equals(await readFile(originalPath()))).toBe(true);
    const previews = await thumbnails.render(originalPath());
    for (const variant of ['small', 'large'] as const) {
      expect(previews![variant].equals(await readPreview(variant))).toBe(true);
    }
    expect(await readdir(join(root, '.incoming'))).toEqual([]);
  });

  it('retries UUIDs reserved by the database, in-flight publications and occupied disk paths', async () => {
    const current = randomUUID();
    const busy = randomUUID();
    const original = randomUUID();
    const preview = randomUUID();
    const next = randomUUID();
    const data = await png('red');
    const publish = (...ids: ReturnType<typeof randomUUID>[]) =>
      uploads.upload(uuid, auth, async store => {
        await store(filename, 'original', Readable.from([data]));
        for (const id of ids) {
          vi.mocked(randomUUID).mockReturnValueOnce(id);
        }
      }, thumbnails);

    const first = await publish(current);
    expect(first.uuid).toBe(current);
    expect(await metadataStore().claimFileUuid(busy)).toBe(true);
    const path = join(root, uuid, original);
    const folder = join(root, '.thumbs', uuid, preview);
    await writeFile(path, 'unrelated original');
    await mkdir(folder);
    await writeFile(join(folder, 'thumbnail.webp'), 'unrelated preview');
    try {
      const saved = await publish(current, busy, original, preview, next);
      expect(saved.uuid).toBe(next);
      expect((await uploads.reader.listing(uuid)).files).toEqual([saved]);
      expect(await readFile(path, 'utf8')).toBe('unrelated original');
      expect(await readFile(join(folder, 'thumbnail.webp'), 'utf8')).toBe('unrelated preview');
      expect(await readdir(join(root, uuid))).not.toContain(preview);
      const used = uploads.storage.budget.used;
      await expect(publish(next, next, next, next, next)).rejects.toMatchObject({ status: 503 });
      expect(uploads.storage.budget.used).toBe(used);
      expect(await readFile(join(root, uuid, next))).toEqual(data);
      expect((await uploads.reader.listing(uuid)).files).toEqual([saved]);
    } finally {
      metadataStore().releaseFileUuid(busy);
    }
  });

  it('rejects a stale delete queued behind a replacement', async () => {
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
    const deleting = uploads.delete(uuid, auth, fileUuid);
    rendering.emit('resume');
    const [saved] = await Promise.all([uploading, expect(deleting).rejects.toMatchObject({ status: 404 })]);
    expect(await readdir(join(root, uuid))).toEqual([saved.uuid]);
    expect((await uploads.reader.listing(uuid)).files).toEqual([saved]);
    expect(await readdir(join(root, '.incoming'))).toEqual([]);
  });

  it('preserves the prior upload on rendering I/O failure, cleans staging, and releases the queue', async () => {
    const contents = await png('red');
    await upload(contents);
    const oldListing = (await uploads.reader.listing(uuid)).files;
    const oldThumbnail = await readPreview();
    const oldLargeThumbnail = await readPreview('large');
    const failure = Object.assign(new Error('disk error'), { code: 'EIO' });
    vi.spyOn(thumbnails, 'render').mockRejectedValueOnce(failure);
    await expect(
      upload(await png('blue')),
    ).rejects.toBe(failure);
    expect(contents.equals(await readFile(originalPath()))).toBe(true);
    expect((await uploads.reader.listing(uuid)).files).toEqual(oldListing);
    expect(oldThumbnail.equals(await readPreview())).toBe(true);
    expect(oldLargeThumbnail.equals(await readPreview('large'))).toBe(true);
    expect(await readdir(join(root, '.incoming'))).toEqual([]);
    await uploads.delete(uuid, auth, fileUuid);
    expect(await readdir(join(root, uuid))).toEqual([]);
  });
});
