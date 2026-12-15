import type { INestApplication } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import sharp from 'sharp';
import request from 'supertest';
import { AppModule } from '../app.module.js';
import type { FileListItemDto } from '../common/file.dto.js';
import { VideoFrameService } from './video-frame.service.js';

const executable = process.env.FFMPEG_PATH?.trim() || 'ffmpeg';
const ffmpegAvailable = await new Promise<boolean>((ready) => {
  execFile(
    executable,
    ['-version'],
    { windowsHide: true, timeout: 3000, maxBuffer: 64 * 1024 },
    (error) => ready(!error),
  );
});

describe('Video thumbnails (e2e)', () => {
  let app: INestApplication | undefined;
  let root: string;
  const uuid = 'videos';
  // The extension and multipart type deliberately do not identify video content.
  const filename = 'clip.bin';
  const encFilename = Buffer.from(filename).toString('base64url');
  const urls = [
    `/thumbnail/${uuid}/${encFilename}`,
    `/thumbnail/large/${uuid}/${encFilename}`,
  ];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'snap-copy-video-e2e-'));
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.restoreAllMocks();
    expect(dirname(root)).toBe(resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
  });

  async function start(ffmpegPath: string) {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ConfigService)
      .useValue(
        new ConfigService({ UPLOAD_DIR: root, FFMPEG_PATH: ffmpegPath }),
      )
      .compile();
    app = module.createNestApplication();
    await app.init();
  }

  function fixture(name: string) {
    return readFile(join(import.meta.dirname, 'fixtures', name));
  }

  async function upload(contents: Buffer) {
    await request(app!.getHttpServer())
      .post(`/upload/${uuid}`)
      .attach('file', contents, {
        filename,
        contentType: 'application/octet-stream',
      })
      .expect(200, { encFilename, filename });
  }

  async function list(): Promise<FileListItemDto[]> {
    const response = await request(app!.getHttpServer())
      .get(`/download/${uuid}`)
      .expect(200);
    return (response.body as { files: FileListItemDto[] }).files;
  }

  async function original(contents: Buffer) {
    const response = await request(app!.getHttpServer())
      .get(`/download/${uuid}/${encFilename}`)
      .expect(200);
    expect(response.body).toEqual(contents);
  }

  async function preview(url: string, width: number, height: number) {
    const response = await request(app!.getHttpServer())
      .get(url)
      .expect(200)
      .expect('Content-Type', 'image/webp')
      .expect('Content-Disposition', 'inline')
      .expect('Cache-Control', 'no-store');
    const data = response.body as Buffer;
    expect(await sharp(data).metadata()).toMatchObject({
      format: 'webp',
      width,
      height,
    });
    return sharp(data).removeAlpha().raw().toBuffer();
  }

  describe.runIf(ffmpegAvailable)('with FFmpeg available', () => {
    beforeEach(async () => {
      await start(executable);
    });

    it.each([
      ['landscape.mp4', 256, 128, 768, 384],
      ['rotated.mov', 128, 256, 384, 768],
      ['landscape.webm', 256, 128, 768, 384],
    ] as const)(
      'serves both sizes from %s at one second with orientation preserved',
      async (name, smallWidth, smallHeight, largeWidth, largeHeight) => {
        const contents = await fixture(name);
        await upload(contents);
        const extractor = vi.spyOn(app!.get(VideoFrameService), 'extract');
        expect(await list()).toEqual([
          {
            encFilename,
            filename,
            size: contents.length,
            expiresAt: expect.any(String),
            thumbnailUrl: urls[0],
            thumbnailLargeUrl: urls[1],
          },
        ]);
        for (const [url, width, height] of [
          [urls[0], smallWidth, smallHeight],
          [urls[1], largeWidth, largeHeight],
        ] as const) {
          const pixels = await preview(url, width, height);
          // The first second is red; the selected frame at one second is blue.
          expect(pixels[0]).toBeLessThan(20);
          expect(pixels[2]).toBeGreaterThan(235);
        }
        await original(contents);
        expect(extractor).not.toHaveBeenCalled();
      },
    );

    it('falls back to the first frame of a short clip without enlarging either size', async () => {
      await upload(await fixture('short.mp4'));
      for (const url of urls) {
        const pixels = await preview(url, 160, 80);
        expect(pixels[0]).toBeLessThan(20);
        expect(pixels[1]).toBeGreaterThan(110);
        expect(pixels[2]).toBeLessThan(20);
      }
    });

    it('replaces both previews, removes them for corrupt video, and deletes them with the original', async () => {
      const contents = await fixture('landscape.mp4');
      await upload(contents);
      await preview(urls[0], 256, 128);
      await preview(urls[1], 768, 384);

      await upload(await fixture('short.mp4'));
      expect((await list())[0]).toMatchObject({
        thumbnailUrl: urls[0],
        thumbnailLargeUrl: urls[1],
      });
      for (const url of urls) {
        const pixels = await preview(url, 160, 80);
        expect(pixels[1]).toBeGreaterThan(110);
        expect(pixels[2]).toBeLessThan(20);
      }

      // Retain the MP4 header but remove the stream data.
      const corrupt = contents.subarray(0, 32);
      await upload(corrupt);
      expect((await list())[0]).toMatchObject({
        thumbnailUrl: null,
        thumbnailLargeUrl: null,
      });
      for (const url of urls) {
        await request(app!.getHttpServer()).get(url).expect(404);
      }
      await original(corrupt);

      await upload(contents);
      for (const url of urls) {
        await request(app!.getHttpServer()).get(url).expect(200);
      }
      await request(app!.getHttpServer())
        .delete(`/upload/${uuid}/${encFilename}`)
        .expect(204);
      expect(await list()).toEqual([]);
      for (const url of urls) {
        await request(app!.getHttpServer()).get(url).expect(404);
      }
      await request(app!.getHttpServer())
        .get(`/download/${uuid}/${encFilename}`)
        .expect(404);
    });
  });

  it('starts without FFmpeg, saves video without previews, and still previews images and GIFs', async () => {
    await start(join(root, 'missing-ffmpeg'));
    const warn = vi.fn();
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(warn);
    for (const format of ['png', 'gif'] as const) {
      const image = await sharp({
        create: { width: 600, height: 300, channels: 3, background: 'red' },
      })
        .toFormat(format)
        .toBuffer();
      await upload(image);
      await preview(urls[0], 256, 128);
      await preview(urls[1], 600, 300);

      const contents = await fixture('landscape.mp4');
      await upload(contents);
      expect((await list())[0]).toMatchObject({
        size: contents.length,
        thumbnailUrl: null,
        thumbnailLargeUrl: null,
      });
      await original(contents);
      for (const url of urls) {
        await request(app!.getHttpServer()).get(url).expect(404);
      }
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('FFMPEG_PATH'));
  });
});
