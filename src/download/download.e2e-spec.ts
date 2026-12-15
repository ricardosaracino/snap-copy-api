import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import request from 'supertest';
import { AppModule } from '../app.module.js';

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

describe('DownloadController (e2e)', () => {
  let app: INestApplication;
  let directory: string;
  let uploadDirectory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'snap-copy-download-test-'));
    uploadDirectory = join(directory, 'uploads');
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ConfigService)
      .useValue(
        new ConfigService({
          UPLOAD_DIR: uploadDirectory,
          UPLOAD_RETENTION_MINUTES: '15',
        }),
      )
      .compile();
    app = module.createNestApplication();
    await app.init();
  });

  async function upload(uuid: string, filename: string, contents: Buffer) {
    const encFilename = Buffer.from(filename, 'utf8').toString('base64url');
    await request(app.getHttpServer())
      .post(`/upload/${encodeURIComponent(uuid)}`)
      .attach('file', contents, filename)
      .expect(200, { encFilename, filename });
    return encFilename;
  }

  async function expectSingleFile(endpoint: string, encFilename: string, size: number) {
    const response = await request(app.getHttpServer()).get(endpoint).expect(200);
    expect(response.body).toEqual({ files: [listItem(encFilename, size)] });
  }

  it('calculates expiry from the file creation time and configured retention', async () => {
    const uuid = 'timestamps';
    const encFilename = await upload(uuid, 'file.txt', Buffer.from('contents'));
    const encodedUuid = Buffer.from(uuid).toString('base64url');
    const path = join(uploadDirectory, encodedUuid, encFilename);
    await utimes(path, new Date(), new Date(Date.now() - 60_000));
    const { birthtimeMs, mtimeMs } = await stat(path);

    const response = await request(app.getHttpServer())
      .get(`/download/${uuid}`)
      .expect(200);

    expect(response.body.files[0]).toEqual({
      ...listItem(encFilename, 8),
      expiresAt: new Date(Math.ceil(birthtimeMs || mtimeMs) + 15 * 60_000).toISOString(),
    });
  });

  it('lists regular files belonging to the supplied identifier', async () => {
    const uuid = 'group name.v1';
    const encodedUuid = Buffer.from(uuid, 'utf8').toString('base64url');
    const encFilenames = await Promise.all([
      upload(uuid, 'z-last.txt', Buffer.from('last')),
      upload(uuid, 'a-first.txt', Buffer.from('first')),
    ]);
    await upload('other-uuid', 'other.txt', Buffer.from('other'));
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

  it('returns an empty list without creating a missing storage directory', async () => {
    await request(app.getHttpServer())
      .get('/download/missing-uuid')
      .expect(200, { files: [] });
    expect(await readdir(directory)).toEqual([]);
  });

  it('returns an empty list for empty and missing UUID directories', async () => {
    const encodedUuid = Buffer.from('empty-uuid', 'utf8').toString('base64url');
    await mkdir(join(uploadDirectory, encodedUuid), { recursive: true });
    await request(app.getHttpServer())
      .get('/download/empty-uuid')
      .expect(200, { files: [] });
    await request(app.getHttpServer())
      .get('/download/missing-uuid')
      .expect(200, { files: [] });
    expect(await readdir(uploadDirectory)).toEqual([encodedUuid]);
  });

  it('streams the original binary bytes with the original attachment name and length', async () => {
    const contents = Buffer.from([0, 1, 2, 127, 128, 254, 255]);
    const encFilename = await upload('arbitrary-uuid', 'sample.bin', contents);
    const response = await request(app.getHttpServer())
      .get(`/download/arbitrary-uuid/${encFilename}`)
      .expect(200)
      .expect('Content-Type', 'application/octet-stream')
      .expect('Content-Length', String(contents.length))
      .expect(
        'Content-Disposition',
        /^attachment; filename=(sample\.bin|"sample\.bin")$/,
      );

    expect(response.body).toEqual(contents);
    await expectSingleFile('/download/arbitrary-uuid', encFilename, contents.length);
    await request(app.getHttpServer())
      .get(`/download/other-uuid/${encFilename}`)
      .expect(404);
  });

  it('preserves Unicode UUIDs and filenames through overwrite, listing and download', async () => {
    const uuid = 'équipe 📁';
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

    expect(response.body).toEqual(contents);
    expect(response.headers['content-disposition']).toContain(
      `filename*=UTF-8''${encodeURIComponent(originalFilename)}`,
    );
  });

  it('escapes quotes in download attachment names', async () => {
    const encFilename = await upload(
      'arbitrary-uuid',
      'report "final".txt',
      Buffer.from('quoted name'),
    );
    await request(app.getHttpServer())
      .get(`/download/arbitrary-uuid/${encFilename}`)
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
      files.map((file) => upload('arbitrary-uuid', file.name, file.contents)),
    );
    const listing = await request(app.getHttpServer())
      .get('/download/arbitrary-uuid')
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
          .get(`/download/arbitrary-uuid/${encFilename}`)
          .expect(200),
      ),
    );

    responses.forEach((response, index) => {
      expect(response.body).toEqual(files[index].contents);
      expect(response.headers['content-length']).toBe(
        String(files[index].contents.length),
      );
    });
  });

  it('returns 404 for a missing file or an encoded name belonging to a directory', async () => {
    const encodedUuid = Buffer.from('arbitrary-uuid', 'utf8').toString(
      'base64url',
    );
    await mkdir(join(uploadDirectory, encodedUuid, 'Zm9sZGVy'), {
      recursive: true,
    });
    await request(app.getHttpServer())
      .get('/download/arbitrary-uuid/c2FtcGxlLnR4dA')
      .expect(404);
    await request(app.getHttpServer())
      .get('/download/arbitrary-uuid/Zm9sZGVy')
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
      .get(`/download/arbitrary-uuid/${encFilename}`)
      .expect(400);
  });

  it('resolves an encoded path-like filename as a literal storage name', async () => {
    const uuid = 'arbitrary-uuid';
    const encodedUuid = Buffer.from(uuid, 'utf8').toString('base64url');
    const encFilename = 'Li4vb3V0c2lkZS50eHQ';
    const endpoint = `/download/${uuid}`;
    await mkdir(join(uploadDirectory, encodedUuid), { recursive: true });
    await writeFile(
      join(uploadDirectory, 'outside.txt'),
      'outside UUID directory',
    );

    await request(app.getHttpServer())
      .get(`${endpoint}/${encFilename}`)
      .expect(404);

    const contents = Buffer.from('encoded entry contents');
    await writeFile(join(uploadDirectory, encodedUuid, encFilename), contents);
    await expectSingleFile(endpoint, encFilename, contents.length);
    const response = await request(app.getHttpServer())
      .get(`${endpoint}/${encFilename}`)
      .expect(200)
      .expect('Content-Type', 'application/octet-stream')
      .expect('Content-Length', String(contents.length))
      .expect(
        'Content-Disposition',
        /^attachment; filename=(outside\.txt|"outside\.txt")$/,
      );

    expect(response.body).toEqual(contents);
    expect(await readFile(join(uploadDirectory, 'outside.txt'), 'utf8')).toBe(
      'outside UUID directory',
    );
  });

  it.each(['../outside', '..\\outside'])(
    'treats UUID %s as a literal identifier inside the configured storage root',
    async (uuid) => {
      await mkdir(uploadDirectory);
      await mkdir(join(directory, 'outside'));
      await writeFile(
        join(directory, 'outside', 'c2FtcGxlLnR4dA'),
        'outside storage',
      );
      const endpoint = `/download/${encodeURIComponent(uuid)}`;

      await request(app.getHttpServer())
        .get(endpoint)
        .expect(200, { files: [] });
      await request(app.getHttpServer())
        .get(`${endpoint}/c2FtcGxlLnR4dA`)
        .expect(404);

      const contents = Buffer.from('inside storage');
      const encFilename = await upload(uuid, 'sample.txt', contents);
      await expectSingleFile(endpoint, encFilename, contents.length);
      const response = await request(app.getHttpServer())
        .get(`${endpoint}/${encFilename}`)
        .expect(200);
      expect(response.body).toEqual(contents);
      const encodedUuid = Buffer.from(uuid, 'utf8').toString('base64url');
      expect(await readdir(uploadDirectory)).toEqual([
        '.incoming',
        encodedUuid,
      ]);
      expect(
        await readFile(join(directory, 'outside', encFilename), 'utf8'),
      ).toBe('outside storage');
    },
  );

  afterEach(async () => {
    await app.close();
    expect(dirname(directory)).toBe(resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });
});
