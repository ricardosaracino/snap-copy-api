import { Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { fileTypeFromFile } from 'file-type';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const MAX_CONCURRENT = 2;
const MAX_QUEUED = 20;
const QUEUE_TIMEOUT_MS = 10_000;
const EXTRACTION_TIMEOUT_MS = 10_000;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_DIAGNOSTIC_BYTES = 64 * 1024;
const VIDEO_FORMATS = new Map([
  ['video/mp4', 'mov'],
  ['video/quicktime', 'mov'],
  ['video/webm', 'matroska'],
]);

// Fit the displayed image, including non-square pixels, without enlargement.
const SCALE = 'min(1,min(512/(iw*sar),512/ih))';
const FRAME_FILTER =
  `scale=w='max(1,trunc(iw*sar*${SCALE}))':` +
  `h='max(1,trunc(ih*${SCALE}))',setsar=1`;

type FailureReason =
  | 'unavailable'
  | 'decode'
  | 'timeout'
  | 'output_limit'
  | 'diagnostic_limit'
  | 'stream'
  | 'shutdown'
  | 'queue_full'
  | 'queue_timeout';
type FrameResult =
  | { kind: 'frame'; data: Buffer }
  | { kind: 'empty' }
  | { kind: 'failed'; reason: FailureReason };
interface WaitingExtraction {
  ready: (acquired: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}
interface RunningExtraction {
  stop: (reason: FailureReason) => void;
  closed: Promise<void>;
}

@Injectable()
export class VideoFrameService implements OnModuleDestroy {
  private readonly logger = new Logger(VideoFrameService.name);
  private readonly executable: string;
  private active = 0;
  private stopping = false;
  private warnedUnavailable = false;
  private readonly waiting: WaitingExtraction[] = [];
  private readonly running = new Set<RunningExtraction>();

  constructor(config: ConfigService) {
    this.executable = config.get<string>('FFMPEG_PATH')?.trim() || 'ffmpeg';
  }

  async extract(path: string): Promise<Buffer | null> {
    if (this.stopping) return null;

    const type = await fileTypeFromFile(path).catch((error: unknown) => {
      // Malformed containers have no preview; storage failures still fail uploads.
      if (error instanceof Error && 'code' in error) throw error;
      return undefined;
    });
    const format = type && VIDEO_FORMATS.get(type.mime);
    if (!format || !(await this.acquire())) return null;

    try {
      const deadline = Date.now() + EXTRACTION_TIMEOUT_MS;
      let result = await this.frame(path, format, 1, deadline);
      if (result.kind === 'empty') {
        result = await this.frame(path, format, 0, deadline);
      }
      if (result.kind === 'frame') return result.data;
      this.warn(result.kind === 'failed' ? result.reason : 'decode');
      return null;
    } finally {
      this.release();
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    for (const entry of this.waiting.splice(0)) {
      clearTimeout(entry.timer);
      entry.ready(false);
    }
    const running = [...this.running];
    for (const extraction of running) extraction.stop('shutdown');
    await Promise.all(running.map((extraction) => extraction.closed));
  }

  private acquire(): Promise<boolean> {
    if (this.stopping) return Promise.resolve(false);
    if (this.active < MAX_CONCURRENT) {
      this.active++;
      return Promise.resolve(true);
    }
    if (this.waiting.length >= MAX_QUEUED) {
      this.warn('queue_full');
      return Promise.resolve(false);
    }
    return new Promise((ready) => {
      const entry: WaitingExtraction = {
        ready,
        timer: setTimeout(() => {
          this.waiting.splice(this.waiting.indexOf(entry), 1);
          this.warn('queue_timeout');
          ready(false);
        }, QUEUE_TIMEOUT_MS),
      };
      this.waiting.push(entry);
    });
  }

  private release(): void {
    this.active--;
    const next = this.waiting.shift();
    if (next) {
      clearTimeout(next.timer);
      this.active++;
      next.ready(true);
    }
  }

  private frame(
    path: string,
    format: string,
    second: number,
    deadline: number,
  ): Promise<FrameResult> {
    if (this.stopping)
      return Promise.resolve({ kind: 'failed', reason: 'shutdown' });
    const remaining = deadline - Date.now();
    if (remaining <= 0)
      return Promise.resolve({ kind: 'failed', reason: 'timeout' });

    return new Promise((done) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(
          this.executable,
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-nostdin',
            '-threads',
            '1',
            '-filter_threads',
            '1',
            '-protocol_whitelist',
            'file,pipe',
            '-f',
            format,
            ...(format === 'mov'
              ? ['-enable_drefs', '0', '-use_absolute_path', '0']
              : []),
            '-ss',
            String(second),
            '-i',
            resolve(path),
            '-map',
            '0:V:0',
            '-an',
            '-sn',
            '-dn',
            '-frames:v',
            '1',
            '-vf',
            FRAME_FILTER,
            '-threads',
            '1',
            '-c:v',
            'png',
            '-f',
            'image2pipe',
            'pipe:1',
          ],
          {
            windowsHide: true,
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
      } catch {
        done({ kind: 'failed', reason: 'unavailable' });
        return;
      }

      let failure: FailureReason | undefined;
      let frameBytes = 0;
      let diagnosticBytes = 0;
      const chunks: Buffer[] = [];
      const stop = (reason: FailureReason) => {
        if (failure) return;
        failure = reason;
        child.kill('SIGKILL');
      };
      let closed = () => {};
      const extraction: RunningExtraction = {
        stop,
        closed: new Promise<void>((ready) => {
          closed = ready;
        }),
      };
      this.running.add(extraction);
      const timer = setTimeout(() => stop('timeout'), remaining);

      child.stdout!.on('data', (chunk: Buffer) => {
        if (failure) return;
        frameBytes += chunk.length;
        if (frameBytes > MAX_FRAME_BYTES) stop('output_limit');
        else chunks.push(chunk);
      });
      child.stderr!.on('data', (chunk: Buffer) => {
        diagnosticBytes += chunk.length;
        if (diagnosticBytes > MAX_DIAGNOSTIC_BYTES) stop('diagnostic_limit');
      });
      child.stdout!.on('error', () => stop('stream'));
      child.stderr!.on('error', () => stop('stream'));
      child.once('error', () => {
        failure ??= 'unavailable';
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        this.running.delete(extraction);
        closed();
        if (failure) done({ kind: 'failed', reason: failure });
        else if (code !== 0) done({ kind: 'failed', reason: 'decode' });
        else if (frameBytes === 0) done({ kind: 'empty' });
        else done({ kind: 'frame', data: Buffer.concat(chunks, frameBytes) });
      });
    });
  }

  private warn(reason: FailureReason): void {
    if (reason === 'shutdown') return;
    if (reason === 'unavailable') {
      if (this.warnedUnavailable) return;
      this.warnedUnavailable = true;
      this.logger.warn(
        'FFmpeg could not run; video uploads will have no preview. Check FFMPEG_PATH.',
      );
      return;
    }
    this.logger.warn('Unable to generate video thumbnail', { reason });
  }
}
