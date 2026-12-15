import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import request from 'supertest';
import { AppModule } from '../app.module.js';

function encode(name: string): string {
  return Buffer.from(name, 'utf8').toString('base64url');
}

describe('UploadController (e2e)', () => {
  let app: INestApplication;
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'snap-copy-upload-test-'));
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ConfigService)
      .useValue(new ConfigService({ UPLOAD_DIR: directory }))
      .compile();
    app = module.createNestApplication();
    await app.init();
  });

  it('saves a file under the encoded UUID and overwrites the same filename', async () => {
    const endpoint = '/upload/arbitrary-uuid';
    const encodedUuid = 'YXJiaXRyYXJ5LXV1aWQ';
    const encFilename = 'c2FtcGxlLnR4dA';
    const path = join(directory, encodedUuid, encFilename);

    await request(app.getHttpServer())
      .post(endpoint)
      .attach('file', Buffer.from('first contents'), 'sample.txt')
      .expect(200, {
        encFilename,
        filename: Buffer.from(encFilename, 'base64url').toString('utf8'),
      });
    expect(await readFile(path, 'utf8')).toBe('first contents');

    await request(app.getHttpServer())
      .post(endpoint)
      .attach('file', Buffer.from('new'), 'sample.txt')
      .expect(200, {
        encFilename,
        filename: Buffer.from(encFilename, 'base64url').toString('utf8'),
      });
    expect(await readFile(path, 'utf8')).toBe('new');
    expect(await readdir(join(directory, encodedUuid))).toEqual([encFilename]);
    expect(await readdir(directory)).toEqual(['.incoming', encodedUuid]);
  });

  it.each(['group name.v1', 'équipe 📁', '../outside', '..\\outside'])(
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
        .attach('file', contents, originalFilename)
        .expect(200, {
          encFilename,
          filename: Buffer.from(encFilename, 'base64url').toString('utf8'),
        });

      expect(await readFile(join(directory, encodedUuid, encFilename))).toEqual(
        contents,
      );
      expect(await readdir(join(directory, encodedUuid))).toEqual([
        encFilename,
      ]);
      expect(await readdir(directory)).toEqual(['.incoming', encodedUuid]);
    },
  );

  it('rejects requests without a file before creating any directory', async () => {
    await request(app.getHttpServer())
      .post('/upload/arbitrary-uuid')
      .send({})
      .expect(400);
    expect(await readdir(directory)).toEqual([]);
  });

  it('cleans staged files when multipart validation rejects an extra file', async () => {
    await request(app.getHttpServer())
      .post('/upload/arbitrary-uuid')
      .attach('file', Buffer.from('first'), 'first.txt')
      .attach('extra', Buffer.from('extra'), 'extra.txt')
      .expect(400);
    expect(await readdir(join(directory, '.incoming'))).toEqual([]);
    await request(app.getHttpServer())
      .get('/download/arbitrary-uuid')
      .expect(200, { files: [] });
  });

  describe('DELETE /upload/:uuid/:encFilename', () => {
    async function upload(uuid: string, name: string, contents: Buffer) {
      const encFilename = encode(name);
      await request(app.getHttpServer())
        .post(`/upload/${encodeURIComponent(uuid)}`)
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
      const uuid = 'arbitrary-uuid';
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
      await upload('other-uuid', 'remove.txt', Buffer.from('other group'));

      const response = await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${encFilename}`)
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
          join(directory, encode('other-uuid'), encFilename),
          'utf8',
        ),
      ).toBe('other group');
    });

    it('retains the UUID directory after deleting its last, zero-byte file', async () => {
      const uuid = 'empty-uuid';
      const encFilename = await upload(uuid, 'empty.bin', Buffer.alloc(0));

      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${encFilename}`)
        .expect(204);
      expect(await readdir(join(directory, encode(uuid)))).toEqual([]);
      await request(app.getHttpServer())
        .get(`/download/${uuid}`)
        .expect(200, { files: [] });
    });

    it('returns 404 for missing UUIDs, missing files, and repeated deletion', async () => {
      const uuid = 'arbitrary-uuid';
      const encFilename = encode('sample.txt');
      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${encFilename}`)
        .expect(404, notFound);
      expect(await readdir(directory)).toEqual([]);

      await upload(uuid, 'sample.txt', Buffer.from('contents'));
      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${encode('missing.txt')}`)
        .expect(404, notFound);
      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${encFilename}`)
        .expect(204);
      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${encFilename}`)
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
          .delete(`/upload/missing-uuid/${encodeURIComponent(encFilename)}`)
          .expect(400, {
            statusCode: 400,
            message: 'Invalid Base64URL encFilename',
            error: 'Bad Request',
          });
        expect(await readdir(directory)).toEqual([]);
      },
    );

    it.each(['équipe 📁', 'group/child', 'group\\child'])(
      'deletes a Unicode filename under the original UUID %j',
      async (uuid) => {
        const encFilename = await upload(
          uuid,
          'résumé 📄.txt',
          Buffer.from('Unicode contents'),
        );
        await request(app.getHttpServer())
          .delete(`/upload/${encodeURIComponent(uuid)}/${encFilename}`)
          .expect(204);
        expect(await readdir(join(directory, encode(uuid)))).toEqual([]);
      },
    );

    it.each(['../outside.txt', '..\\outside.txt'])(
      'deletes the literal encoded entry for %j',
      async (name) => {
        const uuid = 'arbitrary-uuid';
        const encFilename = encode(name);
        const bucket = join(directory, encode(uuid));
        await mkdir(bucket);
        await writeFile(join(directory, 'outside.txt'), 'keep outside file');
        await writeFile(join(bucket, encFilename), 'encoded entry');

        await request(app.getHttpServer())
          .delete(`/upload/${uuid}/${encFilename}`)
          .expect(204);
        expect(await readdir(bucket)).toEqual([]);
        expect(await readFile(join(directory, 'outside.txt'), 'utf8')).toBe(
          'keep outside file',
        );
      },
    );

    it('returns 404 for a directory without deleting its contents', async () => {
      const uuid = 'arbitrary-uuid';
      const encFilename = encode('folder');
      const folder = join(directory, encode(uuid), encFilename);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'keep.txt'), 'keep contents');

      await request(app.getHttpServer())
        .delete(`/upload/${uuid}/${encFilename}`)
        .expect(404, notFound);
      expect(await readFile(join(folder, 'keep.txt'), 'utf8')).toBe(
        'keep contents',
      );
    });

    it('returns one 204 and one 404 for concurrent deletion of the same file', async () => {
      const uuid = 'arbitrary-uuid';
      const encFilename = await upload(
        uuid,
        'sample.txt',
        Buffer.from('contents'),
      );
      const endpoint = `/upload/${uuid}/${encFilename}`;

      const responses = await Promise.all([
        request(app.getHttpServer()).delete(endpoint),
        request(app.getHttpServer()).delete(endpoint),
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
      expect(await readdir(join(directory, encode(uuid)))).toEqual([]);

      await upload(uuid, 'sample.txt', Buffer.from('replacement'));
      await request(app.getHttpServer()).delete(endpoint).expect(204);
      expect(await readdir(join(directory, encode(uuid)))).toEqual([]);
    });
  });

  afterEach(async () => {
    await app.close();
    expect(dirname(directory)).toBe(resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });
});
