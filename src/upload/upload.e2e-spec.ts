import type { INestApplication } from '@nestjs/common';
import { link, mkdir, readdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import request from 'supertest';
import { closeTestApp, createTestApp } from '../../test/create-test-app.js';
import { storedAccess, storedId } from '../../test/database.js';
import { encode, groupId, otherId, sender, uploadStandard } from '../../test/groups.js';
import { createTestDirectory } from '../../test/temp-directory.js';
import { TransferService } from '../transfer/transfer.service.js';

describe('Standard uploads (e2e)', () => {
  let app: INestApplication;
  let directory: string;

  beforeEach(async () => {
    directory = await createTestDirectory('upload-test');
    app = await createTestApp({ UPLOAD_DIR: directory });
  });

  it('reserves a UUID once and checks the matching sender before accepting writes', async () => {
    const server = app.getHttpServer();
    const transfer = '/transfer/' + groupId;
    await request(server).post('/upload').send({ uuid: groupId }).expect(404);
    await request(server).put('/transfer').expect(404);
    await request(server).put('/transfer/wrong').expect(400);
    await request(server).put(transfer).send({ uuid: otherId }).expect(400);
    await request(server).put(transfer).send({ writeToken: 'supplied' }).expect(400);
    const auth = await sender(app, groupId);
    const wrong = await sender(app, otherId);
    await request(server).put(transfer).expect(409);
    const path = '/upload/' + groupId;
    const name = encode('file.txt');
    const record = await storedAccess(app, groupId);
    expect(JSON.stringify(record)).not.toContain(auth.slice(7));
    expect(record.digest).toMatch(/^[a-f0-9]{64}$/);
    await request(server).post(path).attach('file', Buffer.from('no'), 'file.txt').expect(401);
    await request(server).post(path).set('Authorization', wrong)
      .attach('file', Buffer.from('no'), 'file.txt').expect(401);
    expect(await readdir(directory)).not.toContain('.incoming');
    await request(server).post(path).set('Authorization', auth)
      .attach('file', Buffer.from('yes'), 'file.txt').expect(200);
    await request(server).delete(path + '/' + name).expect(401);
    await request(server).delete(path + '/' + name).set('Authorization', wrong).expect(401);
    await request(server).get('/download/' + groupId + '/' + name).expect(200);
    await request(server).delete(path + '/' + name).set('Authorization', auth).expect(204);
  });

  it('keeps the same private sender record across restarts and UUID case changes', async () => {
    const uuid = '71910067-a7f1-41bd-a84a-3b9e1ad2a8a7';
    const created = await request(app.getHttpServer())
      .put('/transfer/' + uuid.toUpperCase())
      .expect('Cache-Control', 'no-store')
      .expect(201);
    expect(created.body).toEqual({
      expiresAt: expect.any(String),
      writeToken: expect.stringMatching(/^[\w-]{43}$/),
    });
    const auth = 'Bearer ' + created.body.writeToken;
    await app.close();
    app = await createTestApp({ UPLOAD_DIR: directory });
    const server = app.getHttpServer();
    await request(server).put('/transfer/' + uuid).expect(409);
    await request(server).get('/download/' + uuid).expect(200, { files: [] });
    await request(server).get('/download/' + uuid + '/access.json').expect(400);
    await request(server)
      .post('/upload/' + uuid.toUpperCase())
      .set('Authorization', auth)
      .attach('file', Buffer.from('original'), 'hello.txt')
      .expect(200);
    await request(server)
      .delete('/upload/' + uuid + '/' + encode('hello.txt'))
      .set('Authorization', auth)
      .expect(204);
    expect(await readdir(join(directory, uuid))).toEqual([]);
  });

  it('uses UUID paths and replaces the original without changing the slug', async () => {
    const endpoint = `/upload/${groupId}`;
    const slug = 'c2FtcGxlLnR4dA';
    let id = '';

    for (const text of ['first contents', 'new']) {
      const saved = await request(app.getHttpServer())
        .post(endpoint)
        .set('Authorization', await sender(app, groupId))
        .attach('file', Buffer.from(text), 'sample.txt')
        .expect(200);
      expect(saved.body).toEqual({
        slug, filename: 'sample.txt', size: Buffer.byteLength(text),
        expiresAt: expect.any(String), thumbnailUrl: null, thumbnailLargeUrl: null,
      });
      const next = await storedId(app, groupId, slug);
      expect(next).toMatch(/^[a-f0-9-]{36}$/);
      expect(next).not.toBe(id);
      id = next;
      expect(await readFile(join(directory, groupId, id), 'utf8')).toBe(text);
    }
    expect(await readdir(join(directory, groupId))).toEqual([id]);
    expect(await readdir(directory)).toEqual(['.incoming', groupId]);
  });

  it.each([groupId, otherId])(
    'keeps the Unicode filename out of paths for %s',
    async (uuid) => {
      const originalFilename = 'résumé 📄.txt';
      const slug = Buffer.from(originalFilename, 'utf8').toString(
        'base64url',
      );
      const contents = Buffer.from('Unicode filename, unchanged contents');

      const saved = await uploadStandard(app, uuid, originalFilename, contents);
      expect(saved).toBe(slug);

      const id = await storedId(app, uuid, slug);
      expect(await readFile(join(directory, uuid, id))).toEqual(
        contents,
      );
      expect(await readdir(join(directory, uuid))).toEqual([id]);
      expect(await readdir(directory)).toEqual(['.incoming', uuid]);
    },
  );

  it('round trips a standard UUID and the largest supported Unicode filename', async () => {
    const filename = 'é'.repeat(95) + 'x';
    const slug = encode(filename);
    expect(slug).toHaveLength(255);
    const server = app.getHttpServer();
    const auth = await sender(app, groupId);
    const saved = await request(server)
      .post('/upload/' + groupId)
      .set('Authorization', auth)
      .attach('file', Buffer.from('data'), filename)
      .expect(200);
    const list = await request(server).get('/download/' + groupId).expect(200);
    expect(list.body.files).toEqual([saved.body]);
    expect(saved.body).toMatchObject({ slug, filename, size: 4 });
    await request(server)
      .delete('/upload/' + groupId + '/' + slug)
      .set('Authorization', auth)
      .expect(204);
  });

  it('rejects oversized standard names before publication and removes the incoming file', async () => {
    const server = app.getHttpServer();
    const filename = 'é'.repeat(96);
    const auth = await sender(app, groupId);
    await request(server)
      .post('/upload/' + groupId)
      .set('Authorization', auth)
      .attach('file', Buffer.from('data'), filename)
      .expect(400, {
        statusCode: 400,
        message: 'Filenames must fit in 191 UTF-8 bytes',
        code: 'FILENAME_TOO_LONG',
        error: 'Bad Request',
      });
    await request(server).get('/thumbnail/' + groupId + '/' + encode(filename)).expect(400);
    await request(server)
      .delete('/upload/' + groupId + '/' + encode(filename))
      .set('Authorization', auth)
      .expect(400);
    expect(await readdir(directory)).toEqual(['.incoming', groupId]);
    expect(await readdir(join(directory, '.incoming'))).toEqual([]);
  });

  it('rejects JSON before staging or renewing a standard upload', async () => {
    const auth = await sender(app, groupId);
    const group = join(directory, groupId);
    const previous = await storedAccess(app, groupId);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    await request(app.getHttpServer())
      .post(`/upload/${groupId}`)
      .set('Authorization', auth)
      .send({})
      .expect(415);
    expect(await readdir(group)).toEqual([]);
    expect(await storedAccess(app, groupId)).toEqual(previous);
    expect(await readdir(directory)).not.toContain('.incoming');
  });

  it('cleans staged files when multipart validation rejects an extra file', async () => {
    await request(app.getHttpServer())
      .post(`/upload/${groupId}`)
      .set('Authorization', await sender(app, groupId))
      .attach('file', Buffer.from('first'), 'first.txt')
      .attach('extra', Buffer.from('extra'), 'extra.txt')
      .expect(400);
    expect(await readdir(join(directory, '.incoming'))).toEqual([]);
    await request(app.getHttpServer())
      .get(`/download/${groupId}`)
      .expect(200, { files: [] });
  });

  it('refuses a linked group for listing, reading, replacing and deleting an original', async () => {
    const target = join(directory, 'other');
    const name = encode('file.txt');
    await mkdir(target);
    await writeFile(join(target, name), 'keep');
    await symlink(target, join(directory, groupId), 'junction');

    const server = app.getHttpServer();
    await request(server).get(`/download/${groupId}`).expect(404);
    await request(server).get(`/download/${groupId}/` + name).expect(404);
    await request(server)
      .post(`/upload/${groupId}`)
      .set('Authorization', 'Bearer ' + 'x'.repeat(43))
      .attach('file', Buffer.from('new'), 'file.txt')
      .expect(404);
    await request(server).delete(`/upload/${groupId}/` + name).set('Authorization', 'Bearer ' + 'x'.repeat(43)).expect(404);
    expect(await readFile(join(target, name), 'utf8')).toBe('keep');
    expect(await readdir(directory)).not.toContain('.incoming');
  });

  it('refuses to list, read, replace or delete hard-linked originals', async () => {
    const target = join(directory, 'other.txt');
    const group = join(directory, groupId);
    const name = encode('file.txt');
    await uploadStandard(app, groupId, 'file.txt', Buffer.from('test'));
    const id = await storedId(app, groupId, name);
    await unlink(join(group, id));
    await writeFile(target, 'keep');
    await link(target, join(group, id));

    const server = app.getHttpServer();
    await request(server).get(`/download/${groupId}`).expect(200, { files: [] });
    await request(server).get(`/download/${groupId}/` + name).expect(404);
    await request(server)
      .post(`/upload/${groupId}`)
      .set('Authorization', await sender(app, groupId))
      .attach('file', Buffer.from('new'), 'file.txt')
      .expect(404);
    await request(server).delete(`/upload/${groupId}/` + name).set('Authorization', await sender(app, groupId)).expect(404);
    expect(await readFile(target, 'utf8')).toBe('keep');
    expect(await readFile(join(group, id), 'utf8')).toBe('keep');
  });

  it('rejects a linked staging directory before storing a multipart file', async () => {
    const target = join(directory, 'other');
    await mkdir(target);
    await symlink(target, join(directory, '.incoming'), 'junction');
    await request(app.getHttpServer())
      .post(`/upload/${groupId}`)
      .set('Authorization', await sender(app, groupId))
      .attach('file', Buffer.from('new'), 'file.txt')
      .expect(404);
    expect(await readdir(target)).toEqual([]);
    expect(await readdir(directory)).toEqual(['.incoming', groupId, 'other']);
  });

  describe('DELETE /upload/:uuid/:slug', () => {
    function upload(uuid: string, filename: string, contents: Buffer) {
      return uploadStandard(app, uuid, filename, contents);
    }

    const notFound = {
      statusCode: 404,
      message: 'File not found',
      error: 'Not Found',
    };

    it('deletes only the selected file and updates listing and download', async () => {
      const uuid = groupId;
      const slug = await upload(
        uuid,
        'remove.txt',
        Buffer.from('remove'),
      );
      const retainedSlug = await upload(
        uuid,
        'keep.txt',
        Buffer.from('keep'),
      );
      await upload(otherId, 'remove.txt', Buffer.from('other group'));

      const response = await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${slug}`)
        .set('Authorization', await sender(app, uuid))
        .expect(204);
      expect(response.text).toBe('');
      const listing = await request(app.getHttpServer())
        .get(`/download/${uuid}`)
        .expect(200);
      expect(listing.body).toEqual({
        files: [
          {
            slug: retainedSlug,
            filename: 'keep.txt',
            size: 4,
            expiresAt: expect.any(String),
            thumbnailUrl: null,
            thumbnailLargeUrl: null,
          },
        ],
      });
      await request(app.getHttpServer())
        .get(`/download/${uuid}/${slug}`)
        .expect(404, notFound);
      expect(
        await readFile(
          join(directory, uuid, await storedId(app, uuid, retainedSlug)),
          'utf8',
        ),
      ).toBe('keep');
      expect(
        await readFile(
          join(directory, otherId, await storedId(app, otherId, slug)),
          'utf8',
        ),
      ).toBe('other group');
    });

    it('retains the UUID directory after deleting its last, zero-byte file', async () => {
      const uuid = groupId;
      const slug = await upload(uuid, 'empty.bin', Buffer.alloc(0));

      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${slug}`)
        .set('Authorization', await sender(app, uuid))
        .expect(204);
      expect(await readdir(join(directory, uuid))).toEqual([]);
      await request(app.getHttpServer())
        .get(`/download/${uuid}`)
        .expect(200, { files: [] });
    });

    it('returns 404 for missing UUIDs, missing files, and repeated deletion', async () => {
      const uuid = groupId;
      const slug = encode('sample.txt');
      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${slug}`)
        .set('Authorization', 'Bearer ' + 'x'.repeat(43))
        .expect(404, notFound);
      expect(await readdir(directory)).toEqual([]);

      await upload(uuid, 'sample.txt', Buffer.from('contents'));
      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${encode('missing.txt')}`)
        .set('Authorization', await sender(app, uuid))
        .expect(404, notFound);
      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${slug}`)
        .set('Authorization', await sender(app, uuid))
        .expect(204);
      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${slug}`)
        .set('Authorization', await sender(app, uuid))
        .expect(404, notFound);
    });

    it.each([
      'sample.txt',
      'c2FtcGxlLnR4dA==',
      '_w',
      'Zh',
      '../outside.txt',
      '..\\outside.txt',
    ])(
      'rejects malformed filename %j before filesystem access',
      async (slug) => {
        await request(app.getHttpServer())
          .delete(`/upload/${otherId}/${encodeURIComponent(slug)}`)
          .expect(400, {
            statusCode: 400,
            message: 'Invalid Base64URL slug',
            error: 'Bad Request',
          });
        expect(await readdir(directory)).toEqual([]);
      },
    );

    it.each([groupId, otherId])(
      'deletes a Unicode filename under the original UUID %j',
      async (uuid) => {
        const slug = await upload(
          uuid,
          'résumé 📄.txt',
          Buffer.from('Unicode contents'),
        );
        await request(app.getHttpServer())
          .delete(`/upload/${uuid}/${slug}`)
          .set('Authorization', await sender(app, uuid))
          .expect(204);
        expect(await readdir(join(directory, uuid))).toEqual([]);
      },
    );

    it.each(['../outside.txt', '..\\outside.txt'])(
      'deletes the literal encoded entry for %j',
      async (name) => {
        const uuid = groupId;
        const slug = encode(name);
        const bucket = join(directory, uuid);
        await sender(app, uuid);
        await writeFile(join(directory, 'outside.txt'), 'keep outside file');
        await app.get(TransferService).standard.upload(uuid, await sender(app, uuid), store =>
          store(name, 'original', Readable.from(['encoded entry'])),
        );

        await request(app.getHttpServer())
          .delete(`/upload/${uuid}/${slug}`)
          .set('Authorization', await sender(app, uuid))
          .expect(204);
        expect(await readdir(bucket)).toEqual([]);
        expect(await readFile(join(directory, 'outside.txt'), 'utf8')).toBe(
          'keep outside file',
        );
      },
    );

    it('returns 404 for a directory without deleting its contents', async () => {
      const uuid = groupId;
      const slug = encode('folder');
      const folder = join(directory, uuid, slug);
      await sender(app, uuid);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'keep.txt'), 'keep contents');

      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${slug}`)
        .set('Authorization', await sender(app, uuid))
        .expect(404, notFound);
      expect(await readFile(join(folder, 'keep.txt'), 'utf8')).toBe(
        'keep contents',
      );
    });

    it('returns one 204 and one 404 for concurrent deletion of the same file', async () => {
      const uuid = groupId;
      const slug = await upload(
        uuid,
        'sample.txt',
        Buffer.from('contents'),
      );
      const endpoint = `/upload/${uuid}/${slug}`;

      const responses = await Promise.all([
        request(app.getHttpServer()).delete(endpoint).set('Authorization', await sender(app, uuid)),
        request(app.getHttpServer()).delete(endpoint).set('Authorization', await sender(app, uuid)),
      ]);
      expect(
        responses.map((response) => response.status).sort((a, b) => a - b),
      ).toEqual([204, 404]);
      expect(responses.find((response) => response.status === 204)?.text).toBe(
        '',
      );
      expect(
        responses.find((response) => response.status === 404)?.body,
      ).toEqual(notFound);
      expect(await readdir(join(directory, uuid))).toEqual([]);

      await upload(uuid, 'sample.txt', Buffer.from('replacement'));
      await request(app.getHttpServer()).delete(endpoint).set('Authorization', await sender(app, uuid)).expect(204);
      expect(await readdir(join(directory, uuid))).toEqual([]);
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeTestApp(app, directory);
  });
});
