import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { fileTypeFromFile } from 'file-type';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { VideoFrameService } from './video-frame.service.js';

vi.mock('file-type', () => ({ fileTypeFromFile: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => true);
  private finished = false;

  close(data?: Buffer, code: number | null = 0): void {
    if (this.finished) return;
    this.finished = true;
    if (data) this.stdout.write(data);
    this.stdout.end();
    this.stderr.end();
    this.emit('close', code);
  }
}

describe('VideoFrameService', () => {
  let service: VideoFrameService;
  let children: FakeChild[];
  const source = 'video with spaces;$(ignored).mp4';
  const frame = Buffer.from('PNG frame bytes');
  const warn = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(fileTypeFromFile).mockResolvedValue({
      ext: 'mp4',
      mime: 'video/mp4',
    });
    children = [];
    vi.mocked(spawn).mockImplementation(() => {
      const child = new FakeChild();
      children.push(child);
      return child as unknown as ReturnType<typeof spawn>;
    });
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(warn);
    service = new VideoFrameService(
      new ConfigService({ FFMPEG_PATH: 'custom ffmpeg.exe' }),
    );
  });

  afterEach(async () => {
    const closing = service.onModuleDestroy();
    for (const child of children) child.close(undefined, null);
    await closing;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  async function started(count: number) {
    await vi.advanceTimersByTimeAsync(0);
    expect(children).toHaveLength(count);
  }

  function argument(call: number, name: string): string | undefined {
    const args = vi.mocked(spawn).mock.calls[call][1] as string[];
    return args[args.indexOf(name) + 1];
  }

  it.each([
    ['mp4', 'video/mp4', 'mov'],
    ['mov', 'video/quicktime', 'mov'],
    ['webm', 'video/webm', 'matroska'],
  ] as const)(
    'extracts %s content with fixed arguments, regardless of its filename',
    async (ext, mime, format) => {
      vi.mocked(fileTypeFromFile).mockResolvedValue({ ext, mime });
      const result = service.extract(source);
      await started(1);
      expect(spawn).toHaveBeenCalledWith(
        'custom ffmpeg.exe',
        expect.any(Array),
        {
          windowsHide: true,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      expect(argument(0, '-i')).toBe(resolve(source));
      expect(argument(0, '-f')).toBe(format);
      expect(argument(0, '-ss')).toBe('1');
      expect(argument(0, '-map')).toBe('0:V:0');
      expect(argument(0, '-frames:v')).toBe('1');
      expect(argument(0, '-protocol_whitelist')).toBe('file,pipe');
      children[0].close(frame);
      expect(await result).toEqual(frame);
    },
  );

  it.each([
    undefined,
    { ext: 'pdf', mime: 'application/pdf' },
    { ext: 'm4a', mime: 'audio/x-m4a' },
    { ext: 'mkv', mime: 'video/x-matroska' },
  ] as const)(
    'skips unsupported content without invoking FFmpeg: %j',
    async (type) => {
      vi.mocked(fileTypeFromFile).mockResolvedValue(type);
      expect(await service.extract('misleading.mp4')).toBeNull();
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it('skips malformed content but propagates filesystem errors', async () => {
    vi.mocked(fileTypeFromFile).mockRejectedValueOnce(
      new Error('End of stream'),
    );
    expect(await service.extract(source)).toBeNull();
    const failure = Object.assign(new Error('disk failure'), { code: 'EIO' });
    vi.mocked(fileTypeFromFile).mockRejectedValueOnce(failure);
    await expect(service.extract(source)).rejects.toBe(failure);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('falls back once to the first frame when seeking produces no frame', async () => {
    const result = service.extract(source);
    await started(1);
    children[0].close();
    await started(2);
    expect(argument(1, '-ss')).toBe('0');
    children[1].close(frame);
    expect(await result).toEqual(frame);
  });

  it('returns no preview when neither position produces a frame', async () => {
    const result = service.extract(source);
    await started(1);
    children[0].close();
    await started(2);
    children[1].close();
    expect(await result).toBeNull();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('discards partial output on decode failure and does not log diagnostic content', async () => {
    const result = service.extract(source);
    await started(1);
    children[0].stderr.write('private filename and decoder diagnostics');
    children[0].close(frame, 1);
    expect(await result).toBeNull();
    expect(warn).toHaveBeenCalledWith('Unable to generate video thumbnail', {
      reason: 'decode',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('warns once for a missing executable, keeps accepting work, and can recover', async () => {
    for (let index = 0; index < 2; index++) {
      const result = service.extract(source);
      await started(index + 1);
      children[index].emit(
        'error',
        Object.assign(new Error('missing executable'), { code: 'ENOENT' }),
      );
      children[index].close(undefined, -1);
      expect(await result).toBeNull();
    }
    expect(warn).toHaveBeenCalledTimes(1);
    const recovered = service.extract(source);
    await started(3);
    children[2].close(frame);
    expect(await recovered).toEqual(frame);
  });

  it('handles an unusable executable argument without failing the upload', async () => {
    vi.mocked(spawn).mockImplementationOnce(() => {
      throw new TypeError('invalid executable');
    });
    expect(await service.extract(source)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['stdout', 4 * 1024 * 1024 + 1, 'output_limit'],
    ['stderr', 64 * 1024 + 1, 'diagnostic_limit'],
  ] as const)(
    'kills excessive %s output and waits for process closure',
    async (stream, bytes, reason) => {
      const result = service.extract(source);
      const settled = vi.fn();
      void result.then(settled);
      await started(1);
      children[0][stream].write(Buffer.alloc(bytes));
      expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).not.toHaveBeenCalled();
      children[0].close(undefined, null);
      expect(await result).toBeNull();
      expect(warn).toHaveBeenCalledWith('Unable to generate video thumbnail', {
        reason,
      });
    },
  );

  it('shares one extraction deadline across the seek and fallback attempts', async () => {
    const result = service.extract(source);
    await started(1);
    await vi.advanceTimersByTimeAsync(6000);
    children[0].close();
    await started(2);
    await vi.advanceTimersByTimeAsync(3999);
    expect(children[1].kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(children[1].kill).toHaveBeenCalledWith('SIGKILL');
    children[1].close(undefined, null);
    expect(await result).toBeNull();
  });

  it('runs two extractions and starts queued work in order only after a slot closes', async () => {
    const results = ['first', 'second', 'third', 'fourth'].map((path) =>
      service.extract(path),
    );
    await started(2);
    children[0].emit('error', new Error('spawn failure'));
    await started(2);
    children[0].close(undefined, -1);
    await started(3);
    expect(argument(2, '-i')).toBe(resolve('third'));
    children[1].close(frame);
    await started(4);
    expect(argument(3, '-i')).toBe(resolve('fourth'));
    children[2].close(frame);
    children[3].close(frame);
    expect(await Promise.all(results)).toEqual([null, frame, frame, frame]);
  });

  it('limits waiting uploads to twenty and cancels pending work during shutdown', async () => {
    const results = Array.from({ length: 23 }, () => service.extract(source));
    await started(2);
    expect(await results[22]).toBeNull();
    expect(warn).toHaveBeenCalledWith('Unable to generate video thumbnail', {
      reason: 'queue_full',
    });
    const closing = service.onModuleDestroy();
    expect(children.every((child) => child.kill.mock.calls.length === 1)).toBe(
      true,
    );
    for (const child of children) child.close(undefined, null);
    await closing;
    expect(
      (await Promise.all(results)).every((result) => result === null),
    ).toBe(true);
    expect(await service.extract(source)).toBeNull();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('expires queued requests after ten seconds without starting them', async () => {
    const first = service.extract(source);
    const second = service.extract(source);
    const queued = service.extract(source);
    await started(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await queued).toBeNull();
    expect(warn).toHaveBeenCalledWith('Unable to generate video thumbnail', {
      reason: 'queue_timeout',
    });
    for (const child of children) {
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      child.close(undefined, null);
    }
    expect(await Promise.all([first, second])).toEqual([null, null]);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('stops extraction on a stream error', async () => {
    const result = service.extract(source);
    await started(1);
    children[0].stdout.emit('error', new Error('read error'));
    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
    children[0].close(undefined, null);
    expect(await result).toBeNull();
  });
});
