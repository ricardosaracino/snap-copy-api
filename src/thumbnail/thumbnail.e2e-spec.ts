import type { INestApplication } from '@nestjs/common';
import { readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import request from 'supertest';
import { closeTestApp, createTestApp } from '../../test/create-test-app.js';
import { groupId, invalidFileUuids, listItem, listStandard, otherId, sender, uploadStandard } from '../../test/groups.js';
import { getStandardPreview, png } from '../../test/preview.js';
import { createTestDirectory } from '../../test/temp-directory.js';
import { ThumbnailService } from './thumbnail.service.js';

describe('Standard thumbnails (e2e)', () => {
  let app: INestApplication;
  let root: string;
  const uuid = groupId;
  const filename = 'photo 📷.png';

  beforeEach(async () => {
    root = await createTestDirectory('thumbnail-e2e');
    app = await createTestApp({ UPLOAD_DIR: root });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeTestApp(app, root);
  });

  function upload(contents: Buffer) {
    return uploadStandard(app, uuid, filename, contents);
  }

  function list() {
    return listStandard(app, uuid);
  }

  it('serves both WebP sizes for the file UUID without caching or changing the original', async () => {
    const contents = await png('red', 800, 400);
    const saved = await request(app.getHttpServer())
      .post('/upload/' + uuid)
      .set('Authorization', await sender(app, uuid))
      .attach('file', contents, filename)
      .expect(200);
    const fileUuid = saved.body.uuid;
    const renderer = vi.spyOn(app.get(ThumbnailService), 'render');
    const files = await list();
    expect(files).toEqual([saved.body]);
    expect(files).toEqual([{
      ...listItem(fileUuid, filename, contents.length),
      thumbnailUrl: `/thumbnail/${uuid}/${fileUuid}`,
      thumbnailLargeUrl: `/thumbnail/large/${uuid}/${fileUuid}`,
    }]);
    expect(renderer).not.toHaveBeenCalled();
    for (const [url, width, height] of [
      [files[0].thumbnailUrl!, 256, 128],
      [files[0].thumbnailLargeUrl!, 768, 384],
    ] as const) {
      const data = await getStandardPreview(app, url, width, height);
      const conditional = await request(app.getHttpServer())
        .get(url)
        .set('If-None-Match', '*')
        .expect(200);
      expect(data.equals(conditional.body)).toBe(true);
      expect(conditional.headers['etag']).toBeUndefined();
      const obsoleteVersion = await request(app.getHttpServer())
        .get(`${url}?v=obsolete`)
        .set('If-None-Match', '"obsolete"')
        .expect(200);
      expect(data.equals(obsoleteVersion.body)).toBe(true);
      expect(obsoleteVersion.headers['etag']).toBeUndefined();
    }
    expect(renderer).not.toHaveBeenCalled();
    const original = await request(app.getHttpServer())
      .get(`/download/${uuid}/${fileUuid}`)
      .expect(200);
    expect(contents.equals(original.body)).toBe(true);
    expect(original.headers['content-disposition']).toContain(
      `filename*=UTF-8''${encodeURIComponent(filename)}`,
    );
    expect(
      await readdir(join(root, uuid)),
    ).toEqual([fileUuid]);
    expect(await readdir(join(root, '.incoming'))).toEqual([]);
    expect(
      await readdir(
        join(
          root,
          '.thumbs',
          uuid,
          fileUuid,
        ),
      ),
    ).toEqual(['thumbnail-large.webp', 'thumbnail.webp']);
  });

  it.each(['thumbnailUrl', 'thumbnailLargeUrl'] as const)(
    'replaces %s on overwrite, clears failed previews, and deletes thumbnails',
    async (field) => {
      await upload(await png('red', 800, 400));
      const oldUrl = (await list())[0][field]!;
      const oldPreview = await request(app.getHttpServer())
        .get(oldUrl)
        .expect(200);
      await upload(await png('blue', 800, 400));
      const newUrl = (await list())[0][field]!;
      expect(newUrl).not.toBe(oldUrl);
      await request(app.getHttpServer()).get(oldUrl).expect(404);
      const newPreview = await request(app.getHttpServer())
        .get(newUrl)
        .expect(200)
        .expect('Cache-Control', 'no-store');
      expect((newPreview.body as Buffer).equals(oldPreview.body)).toBe(false);
      expect(newPreview.headers['etag']).toBeUndefined();

      await upload(Buffer.from('89504e470d0a1a0a00000000626164', 'hex'));
      expect((await list())[0][field]).toBeNull();
      await request(app.getHttpServer()).get(newUrl).expect(404);

      const fileUuid = await upload(await png('green', 800, 400));
      const url = (await list())[0][field]!;
      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${fileUuid}`)
        .set('Authorization', await sender(app, uuid))
        .expect(204);
      expect(await list()).toEqual([]);
      await request(app.getHttpServer()).get(url).expect(404);
      await request(app.getHttpServer())
        .get(`/download/${uuid}/${fileUuid}`)
        .expect(404);
      expect(
        await readdir(
          join(root, '.thumbs', uuid),
        ),
      ).toEqual([]);
    },
  );

  it('uses null for nonimages and returns JSON 404 without generating previews on demand', async () => {
    const contents = Buffer.from('a document with a misleading .png extension');
    const fileUuid = await upload(contents);
    expect(await list()).toEqual([listItem(fileUuid, filename, contents.length)]);
    const renderer = vi.spyOn(app.get(ThumbnailService), 'render');
    for (const prefix of ['/thumbnail', '/thumbnail/large']) {
      await request(app.getHttpServer())
        .get(`${prefix}/${uuid}/${fileUuid}`)
        .expect(404, {
          statusCode: 404,
          message: 'Thumbnail not found',
          error: 'Not Found',
        });
      await request(app.getHttpServer())
        .get(`${prefix}/${otherId}/${fileUuid}`)
        .expect(404);
    }
    expect(renderer).not.toHaveBeenCalled();
    expect(await readdir(root)).not.toContain('.thumbs');
  });

  it.each([
    ['thumbnailUrl', 'thumbnail.webp', 'thumbnailLargeUrl'],
    ['thumbnailLargeUrl', 'thumbnail-large.webp', 'thumbnailUrl'],
  ] as const)(
    'returns null for a missing %s without changing or regenerating the other preview',
    async (missingField, previewFilename, retainedField) => {
      await upload(await png('red', 800, 400));
      const [file] = await list();
      await unlink(
        join(
          root,
          '.thumbs',
          uuid,
          file.uuid,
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

  it.each(invalidFileUuids)(
    'rejects malformed file UUID %j before accessing storage',
    async (fileUuid) => {
      for (const prefix of ['/thumbnail', '/thumbnail/large']) {
        await request(app.getHttpServer())
          .get(`${prefix}/${groupId}/${encodeURIComponent(fileUuid)}`)
          .expect(400, {
            statusCode: 400,
            message: 'Expected a lowercase file UUID v4',
            error: 'Bad Request',
          });
      }
      expect(await readdir(root)).toEqual([]);
    },
  );
});
