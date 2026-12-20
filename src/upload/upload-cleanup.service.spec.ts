import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter, once } from 'node:events';
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, parse } from 'node:path';
import { Readable } from 'node:stream';
import type { MockInstance } from 'vitest';
import { groupId } from '../../test/groups.js';
import { paths } from '../transfer/transfer-paths.js';
import { TransferService } from '../transfer/transfer.service.js';

function standard(config: ConfigService) {
  return new TransferService(config).standard;
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: vi.fn(actual.readdir),
    rm: vi.fn(actual.rm),
    lstat: vi.fn(actual.lstat),
    open: vi.fn(actual.open),
  };
});

const filesystem =
  await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
const tempRoot = await realpath(tmpdir());

describe('upload cleanup', () => {
  const hour = 60 * 60_000;
  let root: string;
  let now: number;
  let cleanup: TransferService['standard'];
  let errorLog: MockInstance<Logger['error']>;

  beforeEach(async () => {
    root = await mkdtemp(join(tempRoot, 'snap-copy-cleanup-'));
    now = Math.floor(Date.now() / 1000) * 1000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    errorLog = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    vi.stubEnv('UPLOAD_RETENTION_MINUTES', undefined);
    cleanup = standard(new ConfigService({ UPLOAD_DIR: root }));
  });

  afterEach(async () => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    expect(dirname(root)).toBe(tempRoot);
    expect(basename(root)).toMatch(/^snap-copy-cleanup-/);
    await filesystem.rm(root, { recursive: true, force: true });
  });

  async function setAge(path: string, ageMs: number): Promise<void> {
    const modified = new Date(now - ageMs);
    await utimes(path, modified, modified);
  }

  async function directory(name: string, ageMs = 0): Promise<string> {
    const path = join(root, name);
    await mkdir(path, { recursive: true });
    await setAge(path, ageMs);
    return path;
  }

  async function file(name: string, ageMs = 0): Promise<string> {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'contents');
    await setAge(path, ageMs);
    return path;
  }

  it('removes expired entries and retains fresh entries and the storage root', async () => {
    await file('expired.txt', hour + 1);
    await directory('expired-directory', hour + 1);
    const freshFile = await file('fresh.txt');
    await directory('fresh-directory');
    await setAge(root, hour * 2);

    await cleanup.cleanup();

    expect(await readdir(root)).toEqual(['fresh-directory', 'fresh.txt']);
    expect(await readFile(freshFile, 'utf8')).toBe('contents');
    expect((await stat(root)).isDirectory()).toBe(true);
  });

  it('keeps a renewed sender and its directory while individual files expire', async () => {
    const group = await directory('group');
    const access = await file(join('group', 'access.json'), hour + 1);
    await writeFile(access, JSON.stringify({ digest: 'a'.repeat(64), expiresAt: now + hour }));
    await setAge(access, hour + 1);
    await file(join('group', 'old.txt'), hour + 1);
    await setAge(group, hour + 1);
    await cleanup.cleanup();
    expect(await readdir(group)).toEqual(['access.json']);
    expect(vi.mocked(open).mock.calls.filter(([path]) => path === access)).toHaveLength(1);
    await setAge(group, hour + 1);
    vi.mocked(Date.now).mockReturnValue(now + hour);
    await cleanup.cleanup();
    expect(await readdir(root)).toEqual([]);
  });

  it('rechecks an expired original after a replacement is published during the scan', async () => {
    const auth = 'Bearer ' + (await cleanup.create(groupId)).writeToken;
    const upload = (value: string) =>
      cleanup.upload(groupId, auth, store => store('item.txt', 'original', Readable.from([value])));
    const { encFilename } = await upload('old');
    const path = join(paths(root, groupId).directory, encFilename);
    await setAge(path, hour);

    let replaced = false;
    vi.mocked(lstat).mockImplementation(async entry => {
      const snapshot = await filesystem.lstat(entry);
      if (entry === path && !replaced) {
        replaced = true;
        await upload('replacement');
      }
      return snapshot;
    });
    await cleanup.cleanup();
    expect(replaced).toBe(true);
    expect(await readFile(path, 'utf8')).toBe('replacement');
    expect(cleanup.storage.transfers.get(groupId)?.count).toBe(1);
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('queues transfer creation behind removal of orphan previews for the same UUID', async () => {
    const { thumbs } = paths(root, groupId);
    await mkdir(thumbs, { recursive: true });
    await setAge(thumbs, hour);
    const create = vi.spyOn(cleanup.storage, 'create');
    let creation: ReturnType<typeof cleanup.create> | undefined;
    let overlapped = false;
    vi.mocked(rm).mockImplementationOnce(async (path, options) => {
      creation = cleanup.create(groupId);
      await filesystem.rm(path, options);
      overlapped = create.mock.calls.length > 0;
    });

    await cleanup.cleanup();
    expect(creation).toBeDefined();
    await creation;
    expect(overlapped).toBe(false);
    expect(cleanup.storage.transfers.has(groupId)).toBe(true);
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('frees the file slot before a staged replacement publishes behind cleanup', async () => {
    const manager = standard(new ConfigService({ UPLOAD_DIR: root, MAX_FILES_PER_TRANSFER: 1 }));
    const auth = 'Bearer ' + (await manager.create(groupId)).writeToken;
    const { encFilename } = await manager.upload(groupId, auth, store =>
      store('item.txt', 'original', Readable.from(['old'])));
    const path = join(paths(root, groupId).directory, encFilename);
    await setAge(path, hour);

    const events = new EventEmitter();
    const staged = once(events, 'staged');
    const replacement = manager.upload(groupId, auth, async store => {
      await store('item.txt', 'original', Readable.from(['replacement']));
      events.emit('staged');
      await once(events, 'publish');
    });
    await staged;
    vi.mocked(rm).mockImplementationOnce(async (entry, options) => {
      events.emit('publish');
      await filesystem.rm(entry, options);
    });

    await Promise.all([manager.cleanup(), replacement]);
    expect(await readFile(path, 'utf8')).toBe('replacement');
    const transfer = manager.storage.transfers.get(groupId)!;
    expect(transfer.count).toBe(1);
    expect(transfer.bytes).toBe(Buffer.byteLength('replacement'));
    expect(manager.storage.budget.used).toBe(transfer.accessBytes + transfer.bytes);
  });

  it('bounds concurrent work across siblings and nested directories in a single sweep', async () => {
    for (let index = 0; index < 36; index++) {
      await file(join('group-' + index, 'old.txt'), hour);
    }

    let active = 0;
    let peak = 0;
    const inspect = vi.mocked(lstat).getMockImplementation()!;
    vi.mocked(lstat).mockImplementation(async (path) => {
      active++;
      peak = Math.max(peak, active);
      try {
        return await inspect(path);
      } finally {
        active--;
      }
    });
    await cleanup.cleanup();
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
    expect(active).toBe(0);
    for (const group of await readdir(root)) {
      expect(await readdir(join(root, group))).toEqual([]);
    }
  });

  it('uses the publication timestamp even when file creation and last access times differ', async () => {
    const expired = await file('expired.txt');
    const recent = await file('recent.txt');
    const past = new Date(now - hour);
    const present = new Date(now);
    await utimes(expired, present, past);
    await utimes(recent, past, present);

    await cleanup.cleanup();

    expect(await readdir(root)).toEqual(['recent.txt']);
  });

  it.each([
    { age: hour - 1, expired: false },
    { age: hour, expired: true },
    { age: hour + 1, expired: true },
  ])(
    'uses an inclusive expiry boundary at age $age ms',
    async ({ age, expired }) => {
      await file('file.txt', age);
      await directory('directory', age);

      await cleanup.cleanup();

      expect(await readdir(root)).toEqual(
        expired ? [] : ['directory', 'file.txt'],
      );
    },
  );

  it.each(['arbitrary-directory', '.incoming', '.thumbs'])(
    'deletes expired %s with all its newer descendants',
    async (name) => {
      await file(join(name, 'new-directory', 'new-file.txt'));
      const expired = join(root, name);
      await setAge(expired, hour);

      await cleanup.cleanup();

      await expect(stat(expired)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readdir(root)).toEqual([]);
    },
  );

  it.each(['arbitrary-directory', '.incoming', '.thumbs'])(
    'searches unexpired %s for expired files and nested directories',
    async (name) => {
      await file(join(name, 'expired-directory', 'new-file.txt'));
      await setAge(join(root, name, 'expired-directory'), hour);
      await file(join(name, 'expired.txt'), hour);
      const fresh = await file(join(name, 'fresh-directory', 'fresh.txt'));
      await setAge(join(root, name), 0);

      await cleanup.cleanup();

      expect(await readdir(join(root, name))).toEqual(['fresh-directory']);
      expect(await readFile(fresh, 'utf8')).toBe('contents');
    },
  );

  it.each(['1', '120'])(
    'honors a configured retention of %s minutes',
    async (minutes) => {
      const configured = standard(
        new ConfigService({
          UPLOAD_DIR: root,
          UPLOAD_RETENTION_MINUTES: minutes,
        }),
      );
      const retentionMs = Number(minutes) * 60_000;
      await file('expired.txt', retentionMs);
      await directory('expired-directory', retentionMs);
      await file('recent.txt', retentionMs - 1);
      await directory('recent-directory', retentionMs - 1);

      await configured.cleanup();

      expect(await readdir(root)).toEqual(['recent-directory', 'recent.txt']);
    },
  );

  it.each([
    '0',
    '-1',
    '1.5',
    '',
    ' ',
    'invalid',
    'NaN',
    'Infinity',
    '1e309',
    '144000000000',
    '9007199254740991',
  ])('rejects invalid retention %j during construction', (minutes) => {
    expect(
      () =>
        standard(
          new ConfigService({
            UPLOAD_DIR: root,
            UPLOAD_RETENTION_MINUTES: minutes,
          }),
        ),
    ).toThrow('UPLOAD_RETENTION_MINUTES must be a positive integer');
  });

  it('ignores a missing upload root without creating it', async () => {
    const missing = join(root, 'missing');
    const configured = standard(
      new ConfigService({ UPLOAD_DIR: missing }),
    );

    await configured.cleanup();

    await expect(stat(missing)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(errorLog).not.toHaveBeenCalled();
  });

  it.each(['', '  ', '.', '..', process.cwd(), parse(process.cwd()).root])(
    'refuses unsafe UPLOAD_DIR %j before cleanup can run',
    (path) => {
      expect(
        () => standard(new ConfigService({ UPLOAD_DIR: path })),
      ).toThrow('UPLOAD_DIR');
    },
  );

  it('does not follow directory links at or below the upload root', async () => {
    const uploads = await directory('uploads');
    const target = await directory('outside');
    const protectedFile = await file(join('outside', 'keep.txt'), hour);
    const link = join(uploads, 'link');
    await symlink(target, link, 'junction');
    await file(join('uploads', 'expired.txt'), hour);

    for (const path of [uploads, link]) {
      const service = standard(
        new ConfigService({ UPLOAD_DIR: path }),
      );
      await service.cleanup();
      expect(await readFile(protectedFile, 'utf8')).toBe('contents');
    }
    expect(await readdir(uploads)).toEqual(['link']);
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('skips a parent replaced by a directory link between sweeps', async () => {
    const parent = await directory('storage');
    const uploads = join(parent, 'uploads');
    const service = standard(
      new ConfigService({ UPLOAD_DIR: uploads }),
    );
    await file(join('storage', 'uploads', 'expired.txt'), hour);
    await service.cleanup();
    expect(await readdir(uploads)).toEqual([]);

    const target = await directory('outside');
    const protectedFile = await file(
      join('outside', 'uploads', 'keep.txt'),
      hour,
    );
    await rename(parent, join(root, 'original'));
    await symlink(target, parent, 'junction');

    await service.cleanup();

    expect(await readFile(protectedFile, 'utf8')).toBe('contents');
    expect(errorLog).not.toHaveBeenCalled();
  });

  it.each(['ENOENT', 'ENOTDIR'])(
    'ignores %s when an entry disappears during a sweep',
    async (code) => {
      const path = await file('disappearing.txt', hour);
      vi.mocked(lstat)
        .mockImplementationOnce(filesystem.lstat)
        .mockImplementationOnce(async () => {
          await filesystem.unlink(path);
          throw Object.assign(new Error('entry disappeared'), { code });
        });

      await expect(cleanup.cleanup()).resolves.toBeUndefined();

      expect(await readdir(root)).toEqual([]);
      expect(errorLog).not.toHaveBeenCalled();
    },
  );

  it.each(['lstat', 'rm'] as const)(
    'logs a %s failure, continues with other entries, and retries on the next sweep',
    async (operation) => {
      await file('first.txt', hour);
      await file('second.txt', hour);
      const failure = Object.assign(new Error('access denied'), {
        code: 'EACCES',
      });
      vi.mocked(lstat).mockImplementationOnce(filesystem.lstat);
      vi.mocked(operation === 'lstat' ? lstat : rm).mockRejectedValueOnce(
        failure,
      );

      await cleanup.cleanup();

      const remaining = await readdir(root);
      expect(remaining).toHaveLength(1);
      expect(errorLog).toHaveBeenCalledExactlyOnceWith(
        'Unable to clean upload path',
        { path: join(root, remaining[0]), error: failure },
      );

      await cleanup.cleanup();
      expect(await readdir(root)).toEqual([]);
    },
  );

  it('logs a directory read failure and retries on the next sweep', async () => {
    await file('expired.txt', hour);
    const failure = Object.assign(new Error('read failed'), { code: 'EIO' });
    vi.mocked(readdir).mockRejectedValueOnce(failure);

    await expect(cleanup.cleanup()).resolves.toBeUndefined();

    expect(await readdir(root)).toEqual(['expired.txt']);
    expect(errorLog).toHaveBeenCalledExactlyOnceWith(
      'Unable to clean upload path',
      { path: root, error: failure },
    );

    await cleanup.cleanup();
    expect(await readdir(root)).toEqual([]);
  });
});
