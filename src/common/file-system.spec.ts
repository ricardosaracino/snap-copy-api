import { NotFoundException } from '@nestjs/common';
import type { FileHandle } from 'node:fs/promises';
import { open } from 'node:fs/promises';
import { openRegularFile, streamRegularFile } from './file-system.js';

vi.mock('node:fs/promises', () => ({ open: vi.fn() }));

describe('file access error handling', () => {
  const close = vi.fn();
  const stat = vi.fn();
  const createReadStream = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    close.mockResolvedValue(undefined);
    stat.mockResolvedValue({ isFile: () => true, size: 42 });
    vi.mocked(open).mockResolvedValue({
      close,
      stat,
      createReadStream,
    } as unknown as FileHandle);
  });

  it.each(['ENOENT', 'ENOTDIR'])('maps %s to 404', async (code) => {
    vi.mocked(open).mockRejectedValue(
      Object.assign(new Error('missing'), { code }),
    );
    await expect(openRegularFile('file')).rejects.toThrow(NotFoundException);
  });

  it('closes the opened handle before rejecting a directory', async () => {
    stat.mockResolvedValue({ isFile: () => false });
    await expect(streamRegularFile('directory')).rejects.toThrow(
      NotFoundException,
    );
    expect(close).toHaveBeenCalledOnce();
    expect(createReadStream).not.toHaveBeenCalled();
  });

  it('closes the handle and preserves unexpected stat failures', async () => {
    const failure = Object.assign(new Error('disk error'), { code: 'EIO' });
    stat.mockRejectedValue(failure);
    await expect(streamRegularFile('file')).rejects.toBe(failure);
    expect(close).toHaveBeenCalledOnce();
  });

  it('preserves access errors instead of turning them into missing files', async () => {
    const failure = Object.assign(new Error('access denied'), {
      code: 'EACCES',
    });
    vi.mocked(open).mockRejectedValue(failure);
    await expect(streamRegularFile('file')).rejects.toBe(failure);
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
