import type { INestApplication } from '@nestjs/common';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import request from 'supertest';
import { createTestApp } from '../../test/create-test-app.js';
import { groupId, otherId, sender } from '../../test/groups.js';

function listItem(encFilename: string, size: number) {
  return {
    encFilename,
    filename: Buffer.from(encFilename, 'base64url').toString('utf8'),
    size,
    expiresAt: expect.any(String),
    thumbnailUrl: null,
    thumbnailLargeUrl: null,
  };
}

describe('Standard downloads (e2e)', () => {
  let app: INestApplication;
  let directory: string;
  let uploadDirectory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'snap-copy-download-test-'));
    uploadDirectory = join(directory, 'uploads');
    app = await createTestApp({ UPLOAD_DIR: uploadDirectory, UPLOAD_RETENTION_MINUTES: 15 });
  });

  async function upload(uuid: string, filename: string, contents: Buffer) {
    const encFilename = Buffer.from(filename, 'utf8').toString('base64url');
    await request(app.getHttpServer())
      .post(`/upload/${encodeURIComponent(uuid)}`)
      .set('Authorization', await sender(app, uuid))
      .attach('file', contents, filename)
      .expect(200, { encFilename, filename });
    return encFilename;
  }

  async function expectSingleFile(endpoint: string, encFilename: string, size: number) {
    const response = await request(app.getHttpServer())
      .get(endpoint)
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(response.body).toEqual({ files: [listItem(encFilename, size)] });
  }

  it('calculates expiry from the stored publication time and configured retention', async () => {
    const uuid = groupId;
    const encFilename = await upload(uuid, 'file.txt', Buffer.from('contents'));
    const encodedUuid = Buffer.from(uuid).toString('base64url');
    const path = join(uploadDirectory, encodedUuid, encFilename);
    await utimes(path, new Date(), new Date(Date.now() - 60_000));
    const { mtimeMs } = await stat(path);

    const response = await request(app.getHttpServer())
      .get(`/download/${uuid}`)
      .expect(200);

    expect(response.body.files[0]).toEqual({
      ...listItem(encFilename, 8),
      expiresAt: new Date(Math.ceil(mtimeMs) + 15 * 60_000).toISOString(),
    });
  });

  it('lists regular files belonging to the supplied identifier', async () => {
    const uuid = groupId;
    const encodedUuid = Buffer.from(uuid, 'utf8').toString('base64url');
    const encFilenames = await Promise.all([
      upload(uuid, 'z-last.txt', Buffer.from('last')),
      upload(uuid, 'a-first.txt', Buffer.from('first')),
    ]);
    await upload(otherId, 'other.txt', Buffer.from('other'));
    await mkdir(join(uploadDirectory, encodedUuid, 'Zm9sZGVy'));
    await writeFile(
      join(uploadDirectory, encodedUuid, 'legacy.txt'),
      'ignored',
    );
    await writeFile(
      join(uploadDirectory, encodedUuid, '_w'),
      'invalid UTF-8 filename',
    );

    const response = await request(app.getHttpServer())
      .get(`/download/${encodeURIComponent(uuid)}`)
      .expect(200);
    expect(response.body).toEqual({
      files: expect.arrayContaining([
        listItem(encFilenames[0], 4),
        listItem(encFilenames[1], 5),
      ]),
    });
    expect(response.body.files).toHaveLength(2);
  });

  it('returns 404 without creating a missing storage directory', async () => {
    await request(app.getHttpServer())
      .get(`/download/${otherId}`)
      .expect(404);
    expect(await readdir(directory)).toEqual([]);
  });

  it('distinguishes an empty transfer from a missing transfer', async () => {
    const encodedUuid = Buffer.from(groupId, 'utf8').toString('base64url');
    await sender(app, groupId);
    await request(app.getHttpServer())
      .get(`/download/${groupId}`)
      .expect(200, { files: [] });
    await request(app.getHttpServer())
      .get(`/download/${otherId}`)
      .expect(404);
    expect(await readdir(uploadDirectory)).toEqual([encodedUuid]);
  });

  it('streams the original binary bytes with the original attachment name and length', async () => {
    const contents = Buffer.from([0, 1, 2, 127, 128, 254, 255]);
    const encFilename = await upload(groupId, 'sample.bin', contents);
    const response = await request(app.getHttpServer())
      .get(`/download/${groupId}/${encFilename}`)
      .expect(200)
      .expect('Cache-Control', 'no-store')
      .expect('X-Content-Type-Options', 'nosniff')
      .expect('Content-Type', 'application/octet-stream')
      .expect('Content-Length', String(contents.length))
      .expect(
        'Content-Disposition',
        /^attachment; filename=(sample\.bin|"sample\.bin")$/,
      );

    expect(contents.equals(response.body)).toBe(true);
    await expectSingleFile(`/download/${groupId}`, encFilename, contents.length);
    await request(app.getHttpServer())
      .get(`/download/${otherId}/${encFilename}`)
      .expect(404);
  });

  it('preserves Unicode filenames through overwrite, listing and download', async () => {
    const uuid = groupId;
    const originalFilename = 'résumé 📄.txt';
    const contents = Buffer.from('a Unicode document: résumé 📄');
    const endpoint = `/download/${encodeURIComponent(uuid)}`;
    const encFilename = await upload(
      uuid,
      originalFilename,
      Buffer.from('first'),
    );

    await expectSingleFile(endpoint, encFilename, 5);
    await upload(uuid, originalFilename, contents);

    await expectSingleFile(endpoint, encFilename, contents.length);
    const response = await request(app.getHttpServer())
      .get(`${endpoint}/${encFilename}`)
      .expect(200);

    expect(contents.equals(response.body)).toBe(true);
    expect(response.headers['content-disposition']).toContain(
      `filename*=UTF-8''${encodeURIComponent(originalFilename)}`,
    );
  });

  it('escapes quotes in download attachment names', async () => {
    const encFilename = await upload(
      groupId,
      'report "final".txt',
      Buffer.from('quoted name'),
    );
    await request(app.getHttpServer())
      .get(`/download/${groupId}/${encFilename}`)
      .expect(200)
      .expect(
        'Content-Disposition',
        'attachment; filename="report \\"final\\".txt"',
      );
  });

  it('supports concurrent independent downloads and zero-byte files', async () => {
    const files = [
      { name: 'first.bin', contents: Buffer.alloc(160 * 1024, 0x01) },
      { name: 'second.bin', contents: Buffer.alloc(160 * 1024, 0xff) },
      { name: 'empty.bin', contents: Buffer.alloc(0) },
    ];
    const encFilenames = await Promise.all(
      files.map((file) => upload(groupId, file.name, file.contents)),
    );
    const listing = await request(app.getHttpServer())
      .get(`/download/${groupId}`)
      .expect(200);
    expect(listing.body).toEqual({
      files: expect.arrayContaining(
        encFilenames.map((encFilename, index) =>
          listItem(encFilename, files[index].contents.length),
        ),
      ),
    });
    expect(listing.body.files).toHaveLength(files.length);
    const responses = await Promise.all(
      encFilenames.map((encFilename) =>
        request(app.getHttpServer())
          .get(`/download/${groupId}/${encFilename}`)
          .expect(200),
      ),
    );

    responses.forEach((response, index) => {
      expect(files[index].contents.equals(response.body)).toBe(true);
      expect(response.headers['content-length']).toBe(
        String(files[index].contents.length),
      );
    });
  });

  it('returns 404 for a missing file or an encoded name belonging to a directory', async () => {
    const encodedUuid = Buffer.from(groupId, 'utf8').toString(
      'base64url',
    );
    await mkdir(join(uploadDirectory, encodedUuid, 'Zm9sZGVy'), {
      recursive: true,
    });
    await request(app.getHttpServer())
      .get(`/download/${groupId}/c2FtcGxlLnR4dA`)
      .expect(404);
    await request(app.getHttpServer())
      .get(`/download/${groupId}/Zm9sZGVy`)
      .expect(404);
  });

  it.each([
    'sample.txt',
    'c2FtcGxlLnR4dA==',
    'A',
    '_w',
    'Zh',
    '..%5Coutside.txt',
  ])('rejects malformed encoded filename %s', async (encFilename) => {
    await request(app.getHttpServer())
      .get(`/download/${groupId}/${encFilename}`)
      .expect(400);
  });

  it.each(['../outside.txt', '..\\outside.txt', 'C:\\folder/sub\\outside.txt'])(
    'lists and downloads the same basename for %j while preserving the storage token',
    async (name) => {
      const uuid = groupId;
      const encodedUuid = Buffer.from(uuid, 'utf8').toString('base64url');
      const encFilename = Buffer.from(name).toString('base64url');
      const endpoint = `/download/${uuid}`;
      await sender(app, uuid);
      await writeFile(
        join(uploadDirectory, 'outside.txt'),
        'outside UUID directory',
      );

      await request(app.getHttpServer())
        .get(`${endpoint}/${encFilename}`)
        .expect(404);

      const contents = Buffer.from('encoded entry contents');
      await writeFile(join(uploadDirectory, encodedUuid, encFilename), contents);
      const listing = await request(app.getHttpServer()).get(endpoint).expect(200);
      expect(listing.body.files).toEqual([
        { ...listItem(encFilename, contents.length), filename: 'outside.txt' },
      ]);
      const response = await request(app.getHttpServer())
        .get(`${endpoint}/${encFilename}`)
        .expect(200)
        .expect('Content-Type', 'application/octet-stream')
        .expect('Content-Length', String(contents.length))
        .expect(
          'Content-Disposition',
          /^attachment; filename=(outside\.txt|"outside\.txt")$/,
        );

      expect(contents.equals(response.body)).toBe(true);
      expect(await readFile(join(uploadDirectory, 'outside.txt'), 'utf8')).toBe(
        'outside UUID directory',
      );
    },
  );

  it.each(['../outside', '..\\outside', 'not-a-uuid', 'équipe 📁', 'group/child'])(
    'rejects %j on all standard routes without publishing any files',
    async (id) => {
      const segment = encodeURIComponent(id);
      const name = 'c2FtcGxlLnR4dA';
      const server = app.getHttpServer();
      await request(server).get('/download/' + segment).expect(400);
      await request(server).get('/download/' + segment + '/' + name).expect(400);
      await request(server).get('/thumbnail/' + segment + '/' + name).expect(400);
      await request(server).get('/thumbnail/large/' + segment + '/' + name).expect(400);
      await request(server).delete('/upload/' + segment + '/' + name).expect(400);
      await request(server).post('/upload/' + segment)
        .attach('file', Buffer.from('inside storage'), 'sample.txt').expect(400);
      expect(await readdir(directory)).toEqual([]);
    },
  );

  afterEach(async () => {
    await app.close();
    expect(dirname(directory)).toBe(resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });
});
