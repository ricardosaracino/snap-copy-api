import { NotFoundException } from '@nestjs/common';
import { EventEmitter, once } from 'node:events';
import { type FileHandle, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { forEachConcurrent, streamRegularFile } from './file-system.js';
import { walkStorage } from './storage-tree.js';

vi.mock('node:fs/promises', () => ({
  readdir: () => Promise.resolve(['first', 'second']),
  lstat: (path: string) => Promise.resolve(path === '.' || path === 'root'
    ? { isDirectory: () => true, isSymbolicLink: () => false }
    : {
        isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false,
        size: 42, nlink: 1, dev: 2, ino: 3,
      }),
  realpath: (path: string) => Promise.resolve(resolve(path)),
  open: vi.fn(),
}));

describe('bounded filesystem work', () => {
  it('keeps work moving without exceeding the limit or waiting on a slow first item', async () => {
    const events = new EventEmitter();
    const started: number[] = [];
    const visited = once(events, 'visited');
    const work = forEachConcurrent([1, 2, 3, 4], async (entry) => {
      started.push(entry);
      if (entry === 1) {
        await once(events, 'release');
      } else if (entry === 4) {
        events.emit('visited');
      }
    }, 2);
    expect(started).toEqual([1, 2]);
    await visited;
    events.emit('release');
    await work;
    expect(started).toEqual([1, 2, 3, 4]);
  });

  it('waits for a running sibling before reporting a directory scan failure', async () => {
    const visited: string[] = [];
    const failure = new Error('disk error');
    const scan = walkStorage('root', {
      batchSize: 2,
      async visit(path) {
        if (path === join('root', 'first')) {
          throw failure;
        }
        if (path === join('root', 'second')) {
          await new Promise<void>(resolve => setImmediate(resolve));
          visited.push(path);
        }
      },
    });
    await expect(scan).rejects.toBe(failure);
    expect(visited).toEqual([join('root', 'second')]);
  });

  it('stops assigning entries after failure and finishes any active operations', async () => {
    const visited: number[] = [];
    const failure = new Error('disk error');
    const work = forEachConcurrent([1, 2, 3], async (entry) => {
      if (entry === 1) {
        throw failure;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      visited.push(entry);
    }, 2);
    await expect(work).rejects.toBe(failure);
    expect(visited).toEqual([2]);
  });
});

describe('file access error handling', () => {
  const close = vi.fn();
  const stat = vi.fn();
  const createReadStream = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    close.mockResolvedValue(undefined);
    stat.mockResolvedValue({ isFile: () => true, size: 42, nlink: 1, dev: 2, ino: 3 });
    vi.mocked(open).mockResolvedValue({
      close,
      stat,
      createReadStream,
    } as unknown as FileHandle);
  });

  it.each(['ENOENT', 'ENOTDIR', 'ELOOP'])('maps %s when opening a file to 404', async (code) => {
    vi.mocked(open).mockRejectedValue(
      Object.assign(new Error('missing'), { code }),
    );
    await expect(streamRegularFile('file')).rejects.toThrow(NotFoundException);
  });

  it('closes the opened handle before rejecting a directory', async () => {
    stat.mockResolvedValue({ isFile: () => false });
    await expect(streamRegularFile('directory')).rejects.toThrow(
      NotFoundException,
    );
    expect(close).toHaveBeenCalledOnce();
    expect(createReadStream).not.toHaveBeenCalled();
  });

  it('closes the handle if a different file was opened', async () => {
    stat.mockResolvedValue({ isFile: () => true, size: 42, nlink: 1, dev: 2, ino: 4 });
    await expect(streamRegularFile('file')).rejects.toThrow(NotFoundException);
    expect(close).toHaveBeenCalledOnce();
    expect(createReadStream).not.toHaveBeenCalled();
  });

  it('closes the handle and preserves unexpected stat failures', async () => {
    const failure = Object.assign(new Error('disk error'), { code: 'EIO' });
    stat.mockRejectedValue(failure);
    await expect(streamRegularFile('file')).rejects.toBe(failure);
    expect(close).toHaveBeenCalledOnce();
  });

  it('returns 404 if the file disappears while checking the opened handle', async () => {
    stat.mockRejectedValue(Object.assign(new Error('removed'), { code: 'ENOENT' }));
    await expect(streamRegularFile('file')).rejects.toThrow(NotFoundException);
    expect(close).toHaveBeenCalledOnce();
  });

  it('preserves access errors instead of turning them into missing files', async () => {
    const failure = Object.assign(new Error('access denied'), {
      code: 'EACCES',
    });
    vi.mocked(open).mockRejectedValue(failure);
    await expect(streamRegularFile('file')).rejects.toBe(failure);
  });

  it('stops at the advertised length without a second read for EOF', async () => {
    await streamRegularFile('file');
    expect(createReadStream).toHaveBeenCalledWith({ end: 41 });
  });

  it('closes the handle if creating the stream fails', async () => {
    const failure = new Error('cannot create stream');
    createReadStream.mockImplementation(() => {
      throw failure;
    });
    await expect(streamRegularFile('file')).rejects.toBe(failure);
    expect(close).toHaveBeenCalledOnce();
  });
});
