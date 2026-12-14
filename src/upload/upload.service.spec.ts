import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import sharp from 'sharp';
import { ThumbnailService } from '../thumbnail/thumbnail.service.js';
import { VideoFrameService } from '../thumbnail/video-frame.service.js';
import { UploadService } from './upload.service.js';

describe('upload and preview coordination', () => {
  let root: string;
  let thumbnails: ThumbnailService;
  let uploads: UploadService;
  const uuid = 'group';
  const filename = 'photo.png';
  const encFilename = Buffer.from(filename).toString('base64url');
  let path: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'snap-copy-upload-service-'));
    const config = new ConfigService({ UPLOAD_DIR: root });
    thumbnails = new ThumbnailService(config, new VideoFrameService(config));
    uploads = new UploadService(config, thumbnails);
    path = join(root, Buffer.from(uuid).toString('base64url'), encFilename);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    expect(dirname(root)).toBe(resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
  });

  function png(background: string) {
    return sharp({ create: { width: 10, height: 10, channels: 3, background } })
      .png()
      .toBuffer();
  }

  async function incoming(contents: Buffer): Promise<Express.Multer.File> {
    const destination = join(root, '.incoming');
    await mkdir(destination, { recursive: true });
    const temporary = randomUUID();
    const path = join(destination, temporary);
    await writeFile(path, contents);
    return {
      filename: temporary,
      originalname: filename,
      path,
      destination,
    } as Express.Multer.File;
  }

  it('cleans a rejected upload without removing another staged file', async () => {
    const pending = await incoming(Buffer.from('pending'));
    const rejected = await incoming(Buffer.from('rejected'));

    await expect(uploads.saveFile('', rejected)).rejects.toThrow(
      'Invalid Base64URL storage name',
    );
    expect(await readdir(pending.destination)).toEqual([pending.filename]);
  });

  it('publishes matching originals and previews for concurrent same-name uploads', async () => {
    const first = await incoming(await png('red'));
    const contents = await png('blue');
    const second = await incoming(contents);
    await Promise.all([
      uploads.saveFile(uuid, first),
      uploads.saveFile(uuid, second),
    ]);
    expect(await readFile(path)).toEqual(contents);
    const previews = await thumbnails.render(path);
    for (const variant of ['small', 'large'] as const) {
      expect(await thumbnails.get(uuid, encFilename, variant)).toEqual(
        previews![variant],
      );
    }
    expect(await readdir(join(root, '.incoming'))).toEqual([]);
  });

  it('waits for pending rendering before deleting, preventing a preview from returning', async () => {
    await uploads.saveFile(uuid, await incoming(await png('red')));
    const replacement = await incoming(await png('blue'));
    const started = deferred();
    const release = deferred();
    const render = thumbnails.render.bind(thumbnails);
    vi.spyOn(thumbnails, 'render').mockImplementationOnce(async (path) => {
      started.resolve();
      await release.promise;
      return render(path);
    });
    const uploading = uploads.saveFile(uuid, replacement);
    await started.promise;
    const deleting = uploads.deleteFile(uuid, encFilename);
    release.resolve();
    await Promise.all([uploading, deleting]);
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await thumbnails.listUrls(uuid, [encFilename])).toEqual(new Map());
    expect(await readdir(join(root, '.incoming'))).toEqual([]);
  });

  it('preserves the prior upload on rendering I/O failure, cleans staging, and releases the queue', async () => {
    const contents = await png('red');
    await uploads.saveFile(uuid, await incoming(contents));
    const oldUrls = await thumbnails.listUrls(uuid, [encFilename]);
    const oldThumbnail = await thumbnails.get(uuid, encFilename);
    const oldLargeThumbnail = await thumbnails.get(uuid, encFilename, 'large');
    const failure = Object.assign(new Error('disk error'), { code: 'EIO' });
    vi.spyOn(thumbnails, 'render').mockRejectedValueOnce(failure);
    await expect(
      uploads.saveFile(uuid, await incoming(await png('blue'))),
    ).rejects.toBe(failure);
    expect(await readFile(path)).toEqual(contents);
    expect(await thumbnails.listUrls(uuid, [encFilename])).toEqual(oldUrls);
    expect(await thumbnails.get(uuid, encFilename)).toEqual(oldThumbnail);
    expect(await thumbnails.get(uuid, encFilename, 'large')).toEqual(
      oldLargeThumbnail,
    );
    expect(await readdir(join(root, '.incoming'))).toEqual([]);
    await uploads.deleteFile(uuid, encFilename);
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

function deferred() {
  let resolve = () => {
  };
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}
