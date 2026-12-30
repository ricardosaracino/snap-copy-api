import { type INestApplication, Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import request from 'supertest';
import { closeTestApp, createTestApp } from '../../test/create-test-app.js';
import { groupId, listItem, listStandard, sender, uploadStandard } from '../../test/groups.js';
import { getStandardPreview } from '../../test/preview.js';
import { createTestDirectory } from '../../test/temp-directory.js';
import { VideoFrameService } from './video-frame.service.js';

const executable = process.env['FFMPEG_PATH']?.trim() || 'ffmpeg';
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
  const uuid = groupId;
  // The extension and multipart type deliberately do not identify video content.
  const filename = 'clip.bin';
  let fileUuid: string;
  let urls: string[];

  beforeEach(async () => {
    root = await createTestDirectory('video-e2e');
  });

  afterEach(async () => {
    await closeTestApp(app, root);
    app = undefined;
    vi.restoreAllMocks();
  });

  async function start(ffmpegPath: string) {
    app = await createTestApp({ UPLOAD_DIR: root, FFMPEG_PATH: ffmpegPath });
  }

  function fixture(name: string) {
    return readFile(join(import.meta.dirname, 'fixtures', name));
  }

  async function upload(contents: Buffer) {
    fileUuid = await uploadStandard(app!, uuid, filename, contents, 'application/octet-stream');
    urls = [
      `/thumbnail/${uuid}/${fileUuid}`,
      `/thumbnail/large/${uuid}/${fileUuid}`,
    ];
  }

  function list() {
    return listStandard(app!, uuid);
  }

  async function original(contents: Buffer) {
    const response = await request(app!.getHttpServer())
      .get(`/download/${uuid}/${fileUuid}`)
      .expect(200);
    expect(contents.equals(response.body)).toBe(true);
  }

  async function preview(url: string, width: number, height: number) {
    const data = await getStandardPreview(app!, url, width, height);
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
            ...listItem(fileUuid, filename, contents.length),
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

    it('replaces both previews with the first frame of a short clip without enlargement', async () => {
      await upload(await fixture('landscape.mp4'));
      const previous = urls;
      await preview(urls[0], 256, 128);
      await preview(urls[1], 768, 384);

      await upload(await fixture('short.mp4'));
      expect((await list())[0]).toMatchObject({
        thumbnailUrl: urls[0],
        thumbnailLargeUrl: urls[1],
      });
      for (const url of previous) {
        await request(app!.getHttpServer()).get(url).expect(404);
      }
      for (const url of urls) {
        const pixels = await preview(url, 160, 80);
        expect(pixels[0]).toBeLessThan(20);
        expect(pixels[1]).toBeGreaterThan(110);
        expect(pixels[2]).toBeLessThan(20);
      }
    });

    it('clears both previews when a corrupt video replaces a playable one', async () => {
      const contents = await fixture('landscape.mp4');
      await upload(contents);
      expect((await list())[0]).toMatchObject({
        thumbnailUrl: urls[0],
        thumbnailLargeUrl: urls[1],
      });

      // Retain the MP4 header but remove the stream data.
      const corrupt = contents.subarray(0, 32);
      const previousUrls = urls;
      await upload(corrupt);
      expect((await list())[0]).toMatchObject({
        thumbnailUrl: null,
        thumbnailLargeUrl: null,
      });
      for (const url of [...previousUrls, ...urls]) {
        await request(app!.getHttpServer()).get(url).expect(404);
      }
      await original(corrupt);
    });

    it('deletes both video previews along with their original', async () => {
      await upload(await fixture('landscape.mp4'));
      for (const url of urls) {
        await request(app!.getHttpServer()).get(url).expect(200);
      }
      await request(app!.getHttpServer())
        .delete(`/upload/${uuid}/${fileUuid}`)
        .set('Authorization', await sender(app!, uuid))
        .expect(204);
      expect(await list()).toEqual([]);
      for (const url of urls) {
        await request(app!.getHttpServer()).get(url).expect(404);
      }
      await request(app!.getHttpServer())
        .get(`/download/${uuid}/${fileUuid}`)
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
