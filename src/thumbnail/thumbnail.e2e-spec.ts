import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import sharp from 'sharp';
import request from 'supertest';
import { AppModule } from '../app.module.js';
import type { FileListItemDto } from '../common/file.dto.js';
import { ThumbnailService } from './thumbnail.service.js';

describe('ThumbnailController (e2e)', () => {
  let app: INestApplication;
  let root: string;
  const uuid = 'équipe 📁/photos';
  const encodedUuid = encodeURIComponent(uuid);
  const filename = 'photo 📷.png';
  const encFilename = Buffer.from(filename).toString('base64url');

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'snap-copy-thumbnail-e2e-'));
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ConfigService)
      .useValue(new ConfigService({ UPLOAD_DIR: root }))
      .compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    expect(dirname(root)).toBe(resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
  });

  async function upload(contents: Buffer) {
    await request(app.getHttpServer())
      .post(`/upload/${encodedUuid}`)
      .attach('file', contents, filename)
      .expect(200, { encFilename, filename });
  }

  async function list(): Promise<FileListItemDto[]> {
    const response = await request(app.getHttpServer())
      .get(`/download/${encodedUuid}`)
      .expect(200);
    return (response.body as { files: FileListItemDto[] }).files;
  }

  function png(background: string) {
    return sharp({
      create: { width: 600, height: 300, channels: 3, background },
    })
      .png()
      .toBuffer();
  }

  it('serves a stable WebP URL without caching while preserving original bytes', async () => {
    const contents = await png('red');
    await upload(contents);
    const renderer = vi.spyOn(app.get(ThumbnailService), 'render');
    const files = await list();
    expect(files).toEqual([
      {
        encFilename,
        filename,
        size: contents.length,
        thumbnailUrl: expect.any(String),
      },
    ]);
    expect(renderer).not.toHaveBeenCalled();
    const url = files[0].thumbnailUrl!;
    expect(url).toBe(`/thumbnail/${encodedUuid}/${encFilename}`);
    const preview = await request(app.getHttpServer())
      .get(url)
      .expect(200)
      .expect('Content-Type', 'image/webp')
      .expect('Content-Disposition', 'inline')
      .expect('Cache-Control', 'no-store');
    const data = preview.body as Buffer;
    expect(await sharp(data).metadata()).toMatchObject({
      format: 'webp',
      width: 256,
      height: 128,
    });
    expect(preview.headers.etag).toBeUndefined();
    const conditional = await request(app.getHttpServer())
      .get(url)
      .set('If-None-Match', '*')
      .expect(200);
    expect(conditional.body).toEqual(data);
    expect(conditional.headers.etag).toBeUndefined();
    const obsoleteVersion = await request(app.getHttpServer())
      .get(`${url}?v=obsolete`)
      .set('If-None-Match', '"obsolete"')
      .expect(200);
    expect(obsoleteVersion.body).toEqual(data);
    expect(obsoleteVersion.headers.etag).toBeUndefined();
    const original = await request(app.getHttpServer())
      .get(`/download/${encodedUuid}/${encFilename}`)
      .expect(200);
    expect(original.body).toEqual(contents);
    expect(original.headers['content-disposition']).toContain(
      `filename*=UTF-8''${encodeURIComponent(filename)}`,
    );
    expect(
      await readdir(join(root, Buffer.from(uuid).toString('base64url'))),
    ).toEqual([encFilename]);
    expect(await readdir(join(root, '.incoming'))).toEqual([]);
    expect(
      await readdir(
        join(
          root,
          '.thumbnails',
          Buffer.from(uuid).toString('base64url'),
          encFilename,
        ),
      ),
    ).toEqual(['thumbnail.webp']);
  });

  it('replaces bytes at the same URL on overwrite, clears failed previews, and deletes thumbnails', async () => {
    await upload(await png('red'));
    const oldUrl = (await list())[0].thumbnailUrl!;
    const oldPreview = await request(app.getHttpServer())
      .get(oldUrl)
      .expect(200);
    await upload(await png('blue'));
    const newUrl = (await list())[0].thumbnailUrl!;
    expect(newUrl).toBe(oldUrl);
    const newPreview = await request(app.getHttpServer())
      .get(oldUrl)
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(newPreview.body).not.toEqual(oldPreview.body);
    expect(newPreview.headers.etag).toBeUndefined();

    await upload(Buffer.from('89504e470d0a1a0a00000000626164', 'hex'));
    expect((await list())[0].thumbnailUrl).toBeNull();
    await request(app.getHttpServer()).get(newUrl).expect(404);

    await upload(await png('green'));
    const url = (await list())[0].thumbnailUrl!;
    await request(app.getHttpServer())
      .delete(`/upload/${encodedUuid}/${encFilename}`)
      .expect(204);
    expect(await list()).toEqual([]);
    await request(app.getHttpServer()).get(url).expect(404);
    await request(app.getHttpServer())
      .get(`/download/${encodedUuid}/${encFilename}`)
      .expect(404);
    expect(
      await readdir(
        join(root, '.thumbnails', Buffer.from(uuid).toString('base64url')),
      ),
    ).toEqual([]);
  });

  it('uses null for nonimages and returns JSON 404 without generating previews on demand', async () => {
    const contents = Buffer.from('a document with a misleading .png extension');
    await upload(contents);
    expect(await list()).toEqual([
      { encFilename, filename, size: contents.length, thumbnailUrl: null },
    ]);
    await request(app.getHttpServer())
      .get(`/thumbnail/${encodedUuid}/${encFilename}`)
      .expect(404, {
        statusCode: 404,
        message: 'Thumbnail not found',
        error: 'Not Found',
      });
    await request(app.getHttpServer())
      .get(`/thumbnail/missing/${encFilename}`)
      .expect(404);
    expect(await readdir(root)).not.toContain('.thumbnails');
  });

  it.each([
    'photo.png',
    '_w',
    'Zh',
    'A',
    'cGhvdG8ucG5n==',
    '../outside',
    '..\\outside',
  ])(
    'rejects malformed encFilename %j before accessing storage',
    async (encFilename) => {
      await request(app.getHttpServer())
        .get(`/thumbnail/group/${encodeURIComponent(encFilename)}`)
        .expect(400, {
          statusCode: 400,
          message: 'Invalid Base64URL encFilename',
          error: 'Bad Request',
        });
      expect(await readdir(root)).toEqual([]);
    },
  );
});
