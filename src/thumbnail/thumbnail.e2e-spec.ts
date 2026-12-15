import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { mkdtemp, readdir, rm, unlink } from 'node:fs/promises';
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
      create: { width: 800, height: 400, channels: 3, background },
    })
      .png()
      .toBuffer();
  }

  it('serves both stable WebP URLs without caching while preserving original bytes', async () => {
    const contents = await png('red');
    await upload(contents);
    const renderer = vi.spyOn(app.get(ThumbnailService), 'render');
    const files = await list();
    expect(files).toEqual([
      {
        encFilename,
        filename,
        size: contents.length,
        expiresAt: expect.any(String),
        thumbnailUrl: expect.any(String),
        thumbnailLargeUrl: expect.any(String),
      },
    ]);
    expect(renderer).not.toHaveBeenCalled();
    expect(files[0].thumbnailUrl).toBe(
      `/thumbnail/${encodedUuid}/${encFilename}`,
    );
    expect(files[0].thumbnailLargeUrl).toBe(
      `/thumbnail/large/${encodedUuid}/${encFilename}`,
    );
    for (const [url, width, height] of [
      [files[0].thumbnailUrl!, 256, 128],
      [files[0].thumbnailLargeUrl!, 768, 384],
    ] as const) {
      const preview = await request(app.getHttpServer())
        .get(url)
        .expect(200)
        .expect('Content-Type', 'image/webp')
        .expect('Content-Disposition', 'inline')
        .expect('Cache-Control', 'no-store');
      const data = preview.body as Buffer;
      expect(await sharp(data).metadata()).toMatchObject({
        format: 'webp',
        width,
        height,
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
    }
    expect(renderer).not.toHaveBeenCalled();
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
    ).toEqual(['thumbnail-large.webp', 'thumbnail.webp']);
  });

  it.each(['thumbnailUrl', 'thumbnailLargeUrl'] as const)(
    'replaces %s on overwrite, clears failed previews, and deletes thumbnails',
    async (field) => {
      await upload(await png('red'));
      const oldUrl = (await list())[0][field]!;
      const oldPreview = await request(app.getHttpServer())
        .get(oldUrl)
        .expect(200);
      await upload(await png('blue'));
      const newUrl = (await list())[0][field]!;
      expect(newUrl).toBe(oldUrl);
      const newPreview = await request(app.getHttpServer())
        .get(oldUrl)
        .expect(200)
        .expect('Cache-Control', 'no-store');
      expect(newPreview.body).not.toEqual(oldPreview.body);
      expect(newPreview.headers.etag).toBeUndefined();

      await upload(Buffer.from('89504e470d0a1a0a00000000626164', 'hex'));
      expect((await list())[0][field]).toBeNull();
      await request(app.getHttpServer()).get(newUrl).expect(404);

      await upload(await png('green'));
      const url = (await list())[0][field]!;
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
    },
  );

  it('uses null for nonimages and returns JSON 404 without generating previews on demand', async () => {
    const contents = Buffer.from('a document with a misleading .png extension');
    await upload(contents);
    expect(await list()).toEqual([
      {
        encFilename,
        filename,
        size: contents.length,
        expiresAt: expect.any(String),
        thumbnailUrl: null,
        thumbnailLargeUrl: null,
      },
    ]);
    const renderer = vi.spyOn(app.get(ThumbnailService), 'render');
    for (const prefix of ['/thumbnail', '/thumbnail/large']) {
      await request(app.getHttpServer())
        .get(`${prefix}/${encodedUuid}/${encFilename}`)
        .expect(404, {
          statusCode: 404,
          message: 'Thumbnail not found',
          error: 'Not Found',
        });
      await request(app.getHttpServer())
        .get(`${prefix}/missing/${encFilename}`)
        .expect(404);
    }
    expect(renderer).not.toHaveBeenCalled();
    expect(await readdir(root)).not.toContain('.thumbnails');
  });

  it.each([
    ['thumbnailUrl', 'thumbnail.webp', 'thumbnailLargeUrl'],
    ['thumbnailLargeUrl', 'thumbnail-large.webp', 'thumbnailUrl'],
  ] as const)(
    'returns null for a missing %s without changing or regenerating the other preview',
    async (missingField, previewFilename, retainedField) => {
      await upload(await png('red'));
      const [file] = await list();
      await unlink(
        join(
          root,
          '.thumbnails',
          Buffer.from(uuid).toString('base64url'),
          encFilename,
          previewFilename,
        ),
      );
      const renderer = vi.spyOn(app.get(ThumbnailService), 'render');

      const [updated] = await list();
      expect(updated[missingField]).toBeNull();
      expect(updated[retainedField]).toBe(file[retainedField]);
      await request(app.getHttpServer()).get(file[missingField]!).expect(404);
      await request(app.getHttpServer()).get(file[retainedField]!).expect(200);
      expect(renderer).not.toHaveBeenCalled();
    },
  );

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
      for (const prefix of ['/thumbnail', '/thumbnail/large']) {
        await request(app.getHttpServer())
          .get(`${prefix}/group/${encodeURIComponent(encFilename)}`)
          .expect(400, {
            statusCode: 400,
            message: 'Invalid Base64URL encFilename',
            error: 'Bad Request',
          });
      }
      expect(await readdir(root)).toEqual([]);
    },
  );
});
