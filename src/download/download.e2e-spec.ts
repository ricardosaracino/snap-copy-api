import type { INestApplication } from '@nestjs/common';
import { mkdir, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import request from 'supertest';
import { closeTestApp, createTestApp } from '../../test/create-test-app.js';
import { groupId, otherId, sender, uploadStandard } from '../../test/groups.js';
import { createTestDirectory } from '../../test/temp-directory.js';
import { TransferService } from '../transfer/transfer.service.js';

function listItem(fileUuid: string, filename: string, size: number) {
  return {
    uuid: fileUuid,
    filename,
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
    directory = await createTestDirectory('download-test');
    uploadDirectory = join(directory, 'uploads');
    app = await createTestApp({ UPLOAD_DIR: uploadDirectory, UPLOAD_RETENTION_MINUTES: 15 });
  });

  function upload(uuid: string, filename: string, contents: Buffer) {
    return uploadStandard(app, uuid, filename, contents);
  }

  async function expectSingleFile(endpoint: string, fileUuid: string, filename: string, size: number) {
    const response = await request(app.getHttpServer())
      .get(endpoint)
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(response.body).toEqual({ files: [listItem(fileUuid, filename, size)] });
  }

  it('keeps the indexed deadline when the modification time changes', async () => {
    const uuid = groupId;
    const published = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(published);
    const fileUuid = await upload(uuid, 'file.txt', Buffer.from('contents'));
    const path = join(uploadDirectory, uuid, fileUuid);
    await utimes(path, new Date(), new Date(Date.now() - 60_000));
    vi.restoreAllMocks();

    const response = await request(app.getHttpServer())
      .get(`/download/${uuid}`)
      .expect(200);

    expect(response.body.files[0]).toEqual({
      ...listItem(fileUuid, 'file.txt', 8),
      expiresAt: new Date(published + 15 * 60_000).toISOString(),
    });
  });

  it('lists regular files belonging to the supplied identifier', async () => {
    const uuid = groupId;
    const fileUuids = await Promise.all([
      upload(uuid, 'z-last.txt', Buffer.from('last')),
      upload(uuid, 'a-first.txt', Buffer.from('first')),
    ]);
    await upload(otherId, 'other.txt', Buffer.from('other'));
    await mkdir(join(uploadDirectory, uuid, 'Zm9sZGVy'));
    await writeFile(
      join(uploadDirectory, uuid, 'legacy.txt'),
      'ignored',
    );
    await writeFile(
      join(uploadDirectory, uuid, '_w'),
      'invalid UTF-8 filename',
    );

    const response = await request(app.getHttpServer())
      .get(`/download/${uuid}`)
      .expect(200);
    expect(response.body).toEqual({
      files: expect.arrayContaining([
        listItem(fileUuids[0], 'z-last.txt', 4),
        listItem(fileUuids[1], 'a-first.txt', 5),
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
    await sender(app, groupId);
    await request(app.getHttpServer())
      .get(`/download/${groupId}`)
      .expect(200, { files: [] });
    await request(app.getHttpServer())
      .get(`/download/${otherId}`)
      .expect(404);
    expect(await readdir(uploadDirectory)).toEqual([groupId]);
  });

  it('streams the original binary bytes with the original attachment name and length', async () => {
    const contents = Buffer.from([0, 1, 2, 127, 128, 254, 255]);
    const fileUuid = await upload(groupId, 'sample.bin', contents);
    const response = await request(app.getHttpServer())
      .get(`/download/${groupId}/${fileUuid}`)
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
    await expectSingleFile(`/download/${groupId}`, fileUuid, 'sample.bin', contents.length);
    await request(app.getHttpServer())
      .get(`/download/${otherId}/${fileUuid}`)
      .expect(404);
  });

  it('preserves Unicode filenames through overwrite, listing and download', async () => {
    const uuid = groupId;
    const originalFilename = 'résumé 📄.txt';
    const contents = Buffer.from('a Unicode document: résumé 📄');
    const endpoint = `/download/${uuid}`;
    const fileUuid = await upload(
      uuid,
      originalFilename,
      Buffer.from('first'),
    );

    await expectSingleFile(endpoint, fileUuid, originalFilename, 5);
    const replacement = await upload(uuid, originalFilename, contents);

    expect(replacement).not.toBe(fileUuid);
    await request(app.getHttpServer()).get(`${endpoint}/${fileUuid}`).expect(404);
    await expectSingleFile(endpoint, replacement, originalFilename, contents.length);
    const response = await request(app.getHttpServer())
      .get(`${endpoint}/${replacement}`)
      .expect(200);

    expect(contents.equals(response.body)).toBe(true);
    expect(response.headers['content-disposition']).toContain(
      `filename*=UTF-8''${encodeURIComponent(originalFilename)}`,
    );
  });

  it('escapes quotes in download attachment names', async () => {
    const fileUuid = await upload(
      groupId,
      'report "final".txt',
      Buffer.from('quoted name'),
    );
    await request(app.getHttpServer())
      .get(`/download/${groupId}/${fileUuid}`)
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
    const fileUuids = await Promise.all(
      files.map((file) => upload(groupId, file.name, file.contents)),
    );
    const listing = await request(app.getHttpServer())
      .get(`/download/${groupId}`)
      .expect(200);
    expect(listing.body).toEqual({
      files: expect.arrayContaining(
        fileUuids.map((fileUuid, index) =>
          listItem(fileUuid, files[index].name, files[index].contents.length),
        ),
      ),
    });
    expect(listing.body.files).toHaveLength(files.length);
    const responses = await Promise.all(
      fileUuids.map((fileUuid) =>
        request(app.getHttpServer())
          .get(`/download/${groupId}/${fileUuid}`)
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

  it('returns 404 for a missing file or a UUID belonging to a directory', async () => {
    await mkdir(join(uploadDirectory, groupId, otherId), {
      recursive: true,
    });
    await request(app.getHttpServer())
      .get(`/download/${groupId}/${groupId}`)
      .expect(404);
    await request(app.getHttpServer())
      .get(`/download/${groupId}/${otherId}`)
      .expect(404);
  });

  it.each([
    'sample.txt',
    'c2FtcGxlLnR4dA',
    'c2FtcGxlLnR4dA==',
    'A',
    '_w',
    'Zh',
    '..%5Coutside.txt',
  ])('rejects malformed file UUID %s', async (fileUuid) => {
    await request(app.getHttpServer())
      .get(`/download/${groupId}/${fileUuid}`)
      .expect(400);
  });

  it.each(['../outside.txt', '..\\outside.txt', 'C:\\folder/sub\\outside.txt'])(
    'lists and downloads the same basename for %j while using the file UUID',
    async (name) => {
      const uuid = groupId;
      const endpoint = `/download/${uuid}`;
      await sender(app, uuid);
      await writeFile(
        join(uploadDirectory, 'outside.txt'),
        'outside UUID directory',
      );

      await request(app.getHttpServer())
        .get(`${endpoint}/${otherId}`)
        .expect(404);

      const contents = Buffer.from('encoded entry contents');
      const { uuid: fileUuid } = await app.get(TransferService).standard.upload(uuid, await sender(app, uuid), store =>
        store(name, 'original', Readable.from([contents])),
      );
      const listing = await request(app.getHttpServer()).get(endpoint).expect(200);
      expect(listing.body.files).toEqual([
        listItem(fileUuid, 'outside.txt', contents.length),
      ]);
      const response = await request(app.getHttpServer())
        .get(`${endpoint}/${fileUuid}`)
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
      const name = otherId;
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
    await closeTestApp(app, directory);
  });
});
