import type { INestApplication } from '@nestjs/common';
import { link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import request from 'supertest';
import { createTestApp } from '../../test/create-test-app.js';
import { groupId, otherId, sender } from '../../test/groups.js';

function encode(name: string): string {
  return Buffer.from(name, 'utf8').toString('base64url');
}

describe('Standard uploads (e2e)', () => {
  let app: INestApplication;
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'snap-copy-upload-test-'));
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
    const record = await readFile(join(directory, encode(groupId), 'access.json'), 'utf8');
    expect(record).not.toContain(auth.slice(7));
    expect(Object.keys(JSON.parse(record)).sort()).toEqual(['digest', 'expiresAt']);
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
    expect(await readdir(join(directory, encode(uuid)))).toEqual(['access.json']);
  });

  it('saves a file under the encoded UUID and overwrites the same filename', async () => {
    const endpoint = `/upload/${groupId}`;
    const encodedUuid = encode(groupId);
    const encFilename = 'c2FtcGxlLnR4dA';
    const path = join(directory, encodedUuid, encFilename);

    await request(app.getHttpServer())
      .post(endpoint)
      .set('Authorization', await sender(app, groupId))
      .attach('file', Buffer.from('first contents'), 'sample.txt')
      .expect(200, {
        encFilename,
        filename: Buffer.from(encFilename, 'base64url').toString('utf8'),
      });
    expect(await readFile(path, 'utf8')).toBe('first contents');

    await request(app.getHttpServer())
      .post(endpoint)
      .set('Authorization', await sender(app, groupId))
      .attach('file', Buffer.from('new'), 'sample.txt')
      .expect(200, {
        encFilename,
        filename: Buffer.from(encFilename, 'base64url').toString('utf8'),
      });
    expect(await readFile(path, 'utf8')).toBe('new');
    expect(await readdir(join(directory, encodedUuid))).toEqual(['access.json', encFilename].sort());
    expect(await readdir(directory)).toEqual(['.incoming', encodedUuid]);
  });

  it.each([groupId, otherId])(
    'encodes UUID %s and a Unicode filename as single path components',
    async (uuid) => {
      const encodedUuid = Buffer.from(uuid, 'utf8').toString('base64url');
      const originalFilename = 'résumé 📄.txt';
      const encFilename = Buffer.from(originalFilename, 'utf8').toString(
        'base64url',
      );
      const contents = Buffer.from('Unicode filename, unchanged contents');

      await request(app.getHttpServer())
        .post(`/upload/${encodeURIComponent(uuid)}`)
        .set('Authorization', await sender(app, uuid))
        .attach('file', contents, originalFilename)
        .expect(200, {
          encFilename,
          filename: Buffer.from(encFilename, 'base64url').toString('utf8'),
        });

      expect(await readFile(join(directory, encodedUuid, encFilename))).toEqual(
        contents,
      );
      expect(await readdir(join(directory, encodedUuid))).toEqual([
        'access.json',
        encFilename,
      ].sort());
      expect(await readdir(directory)).toEqual(['.incoming', encodedUuid]);
    },
  );

  it('round trips a standard UUID and the largest Unicode filename that fit on disk', async () => {
    const filename = 'é'.repeat(95) + 'x';
    const encFilename = encode(filename);
    expect(encFilename).toHaveLength(255);
    const server = app.getHttpServer();
    const auth = await sender(app, groupId);
    await request(server)
      .post('/upload/' + groupId)
      .set('Authorization', auth)
      .attach('file', Buffer.from('data'), filename)
      .expect(200, { encFilename, filename });
    const list = await request(server).get('/download/' + groupId).expect(200);
    expect(list.body.files).toMatchObject([{ encFilename, filename, size: 4 }]);
    await request(server)
      .delete('/upload/' + groupId + '/' + encFilename)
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
    expect(await readdir(directory)).toEqual(['.incoming', encode(groupId)]);
    expect(await readdir(join(directory, '.incoming'))).toEqual([]);
  });

  it('rejects JSON before staging or renewing a standard upload', async () => {
    const auth = await sender(app, groupId);
    const group = join(directory, encode(groupId));
    const record = join(group, 'access.json');
    const previous = await readFile(record, 'utf8');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    await request(app.getHttpServer())
      .post(`/upload/${groupId}`)
      .set('Authorization', auth)
      .send({})
      .expect(415);
    expect(await readdir(group)).toEqual(['access.json']);
    expect(await readFile(record, 'utf8')).toBe(previous);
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
    await symlink(target, join(directory, encode(groupId)), 'junction');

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
    const group = join(directory, encode(groupId));
    const name = encode('file.txt');
    await sender(app, groupId);
    await writeFile(target, 'keep');
    await link(target, join(group, name));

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
    expect(await readFile(join(group, name), 'utf8')).toBe('keep');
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
    expect(await readdir(directory)).toEqual(['.incoming', encode(groupId), 'other']);
  });

  describe('DELETE /upload/:uuid/:encFilename', () => {
    async function upload(uuid: string, name: string, contents: Buffer) {
      const encFilename = encode(name);
      await request(app.getHttpServer())
        .post(`/upload/${encodeURIComponent(uuid)}`)
        .set('Authorization', await sender(app, uuid))
        .attach('file', contents, name)
        .expect(200, {
          encFilename,
          filename: Buffer.from(encFilename, 'base64url').toString('utf8'),
        });
      return encFilename;
    }

    const notFound = {
      statusCode: 404,
      message: 'File not found',
      error: 'Not Found',
    };

    it('deletes only the selected file and updates listing and download', async () => {
      const uuid = groupId;
      const encFilename = await upload(
        uuid,
        'remove.txt',
        Buffer.from('remove'),
      );
      const retainedEncFilename = await upload(
        uuid,
        'keep.txt',
        Buffer.from('keep'),
      );
      await upload(otherId, 'remove.txt', Buffer.from('other group'));

      const response = await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${encFilename}`)
        .set('Authorization', await sender(app, uuid))
        .expect(204);
      expect(response.text).toBe('');
      const listing = await request(app.getHttpServer())
        .get(`/download/${uuid}`)
        .expect(200);
      expect(listing.body).toEqual({
        files: [
          {
            encFilename: retainedEncFilename,
            filename: 'keep.txt',
            size: 4,
            expiresAt: expect.any(String),
            thumbnailUrl: null,
            thumbnailLargeUrl: null,
          },
        ],
      });
      await request(app.getHttpServer())
        .get(`/download/${uuid}/${encFilename}`)
        .expect(404, notFound);
      expect(
        await readFile(
          join(directory, encode(uuid), retainedEncFilename),
          'utf8',
        ),
      ).toBe('keep');
      expect(
        await readFile(
          join(directory, encode(otherId), encFilename),
          'utf8',
        ),
      ).toBe('other group');
    });

    it('retains the UUID directory after deleting its last, zero-byte file', async () => {
      const uuid = groupId;
      const encFilename = await upload(uuid, 'empty.bin', Buffer.alloc(0));

      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${encFilename}`)
        .set('Authorization', await sender(app, uuid))
        .expect(204);
      expect(await readdir(join(directory, encode(uuid)))).toEqual(['access.json']);
      await request(app.getHttpServer())
        .get(`/download/${uuid}`)
        .expect(200, { files: [] });
    });

    it('returns 404 for missing UUIDs, missing files, and repeated deletion', async () => {
      const uuid = groupId;
      const encFilename = encode('sample.txt');
      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${encFilename}`)
        .set('Authorization', 'Bearer ' + 'x'.repeat(43))
        .expect(404, notFound);
      expect(await readdir(directory)).toEqual([]);

      await upload(uuid, 'sample.txt', Buffer.from('contents'));
      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${encode('missing.txt')}`)
        .set('Authorization', await sender(app, uuid))
        .expect(404, notFound);
      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${encFilename}`)
        .set('Authorization', await sender(app, uuid))
        .expect(204);
      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${encFilename}`)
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
      async (encFilename) => {
        await request(app.getHttpServer())
          .delete(`/upload/${otherId}/${encodeURIComponent(encFilename)}`)
          .expect(400, {
            statusCode: 400,
            message: 'Invalid Base64URL encFilename',
            error: 'Bad Request',
          });
        expect(await readdir(directory)).toEqual([]);
      },
    );

    it.each([groupId, otherId])(
      'deletes a Unicode filename under the original UUID %j',
      async (uuid) => {
        const encFilename = await upload(
          uuid,
          'résumé 📄.txt',
          Buffer.from('Unicode contents'),
        );
        await request(app.getHttpServer())
          .delete(`/upload/${encodeURIComponent(uuid)}/${encFilename}`)
          .set('Authorization', await sender(app, uuid))
          .expect(204);
        expect(await readdir(join(directory, encode(uuid)))).toEqual(['access.json']);
      },
    );

    it.each(['../outside.txt', '..\\outside.txt'])(
      'deletes the literal encoded entry for %j',
      async (name) => {
        const uuid = groupId;
        const encFilename = encode(name);
        const bucket = join(directory, encode(uuid));
        await sender(app, uuid);
        await writeFile(join(directory, 'outside.txt'), 'keep outside file');
        await writeFile(join(bucket, encFilename), 'encoded entry');

        await request(app.getHttpServer())
          .delete(`/upload/${uuid}/${encFilename}`)
          .set('Authorization', await sender(app, uuid))
          .expect(204);
        expect(await readdir(bucket)).toEqual(['access.json']);
        expect(await readFile(join(directory, 'outside.txt'), 'utf8')).toBe(
          'keep outside file',
        );
      },
    );

    it('returns 404 for a directory without deleting its contents', async () => {
      const uuid = groupId;
      const encFilename = encode('folder');
      const folder = join(directory, encode(uuid), encFilename);
      await sender(app, uuid);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'keep.txt'), 'keep contents');

      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${encFilename}`)
        .set('Authorization', await sender(app, uuid))
        .expect(404, notFound);
      expect(await readFile(join(folder, 'keep.txt'), 'utf8')).toBe(
        'keep contents',
      );
    });

    it('returns one 204 and one 404 for concurrent deletion of the same file', async () => {
      const uuid = groupId;
      const encFilename = await upload(
        uuid,
        'sample.txt',
        Buffer.from('contents'),
      );
      const endpoint = `/upload/${uuid}/${encFilename}`;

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
      expect(await readdir(join(directory, encode(uuid)))).toEqual(['access.json']);

      await upload(uuid, 'sample.txt', Buffer.from('replacement'));
      await request(app.getHttpServer()).delete(endpoint).set('Authorization', await sender(app, uuid)).expect(204);
      expect(await readdir(join(directory, encode(uuid)))).toEqual(['access.json']);
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    expect(dirname(directory)).toBe(resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });
});
