import type { ConfigService } from '@nestjs/config';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, open, readdir, statfs } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  checkRoot,
  ensureDirectory,
  fileSystemCode,
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  readRegularFile,
  requireDirectory,
  requireFile,
} from '../common/file-system.js';
import { overlaps, storageRoots } from '../transfer/transfer-paths.js';

export function databasePath(config: ConfigService) {

  const value = config.get<string>('DATABASE_PATH') ?? '';

  const app = resolve(import.meta.dirname, '../..');

  const path = resolve(app, value);

  const parent = dirname(path);

  const local = config.get('NODE_ENV') !== 'production' && parent === join(app, 'database');

  const external = isAbsolute(value) && !overlaps(parent, app) && !overlaps(parent, process.cwd());

  if (
    !(local || external) ||
    path.startsWith('\\\\') ||
    value.startsWith('//') ||
    value.split(/[\\/]/).includes('..') ||
    !/^[\w-]+\.db$/.test(basename(path)) ||
    parent === parse(path).root ||
    Object.values(storageRoots(config)).some((root) => overlaps(parent, root))
  ) {
    throw new Error('DATABASE_PATH must identify a .db file in a separate private directory');
  }

  return path;
}

// Windows mode bits do not describe directory ACLs. Only restrict a directory we just made.
async function checkWindowsDirectory(parent: string, created: boolean) {

  const script = `
    $ErrorActionPreference = 'Stop'
    $path = $env:SNAPCOPY_DB_DIR
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($path)).DriveType -ne 'Fixed') { exit 1 }
    if ($env:SNAPCOPY_NEW_DIR -eq 'yes') {
      $acl = Get-Acl -LiteralPath $path
      $acl.SetAccessRuleProtection($true, $false)
      $rule = [Security.AccessControl.FileSystemAccessRule]::new(
        $user, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
      $acl.SetAccessRule($rule)
      Set-Acl -LiteralPath $path -AclObject $acl
    }
    $allowed = @($user.Value, 'S-1-5-18', 'S-1-5-32-544')
    foreach ($item in @($path) + @(Get-ChildItem -LiteralPath $path -Force -Name |
        ForEach-Object { Join-Path $path $_ })) {
      $acl = Get-Acl -LiteralPath $item
      $sid = [Security.Principal.SecurityIdentifier]
      if ($acl.GetOwner($sid).Value -notin $allowed) { exit 1 }
      foreach ($rule in $acl.GetAccessRules($true, $true, $sid)) {
        if ($rule.AccessControlType -eq 'Allow' -and
            $rule.IdentityReference.Value -notin $allowed) { exit 1 }
      }
    }
  `;

  await promisify(execFile)(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      windowsHide: true,
      env: { ...process.env, SNAPCOPY_DB_DIR: parent, SNAPCOPY_NEW_DIR: created ? 'yes' : 'no' },
    },
  );
}

async function createFile(path: string, content: string) {

  const file = await open(path, 'wx', PRIVATE_FILE_MODE);

  try {

    await file.writeFile(content);
    await file.sync();

  } finally {

    await file.close();
  }
}

async function prepare(path: string, install: boolean) {

  const parent = dirname(path);

  const marker = path + '.identity';

  let created = false;

  await checkRoot(parent);

  if (install) {
    await ensureDirectory(dirname(parent));

    try {

      await mkdir(parent, { mode: PRIVATE_DIRECTORY_MODE });
      created = true;

    } catch (error) {

      if (fileSystemCode(error) !== 'EEXIST') {
        throw error;
      }
    }
  }

  await requireDirectory(parent);

  const entries = await readdir(parent);

  const allowed = [path, marker, path + '-wal', path + '-shm', path + '-journal'];

  for (const entry of entries) {
    const file = join(parent, entry);

    if (install || !allowed.includes(file)) {
      throw new Error('Unexpected database directory contents');
    }

    await requireFile(file);
  }

  if (process.platform === 'win32') {
    await checkWindowsDirectory(parent, created);
  } else {
    // NFS, SMB and CIFS cannot provide the local shared memory required by WAL.
    const { type } = await statfs(parent);

    if ([0x6969, 0x517b, 0xff534d42, 0xfe534d42].includes(type >>> 0)) {
      throw new Error('Network filesystem');
    }

    for (const target of [parent, ...entries.map((name) => join(parent, name))]) {
      const info = await lstat(target);

      if (
        info.uid !== process.getuid?.() ||
        (info.mode & 0o077) !== 0 ||
        (info.mode & 0o200) === 0
      ) {
        throw new Error('Insecure or read-only database storage');
      }
    }
  }

  await access(parent, constants.W_OK | constants.X_OK);

  if (install) {
    const identity = randomUUID();

    await createFile(marker, identity);
    await createFile(path, '');

    return identity;
  }

  await requireFile(path, Infinity, 100);

  await access(path, constants.R_OK | constants.W_OK);

  return z.uuidv4().parse((await readRegularFile(marker, 36)).toString('utf8'));
}

export async function databaseFiles(config: ConfigService, install = false) {

  const path = databasePath(config);

  try {

    return { path, identity: await prepare(path, install), install };

  } catch {

    throw new Error(
      install
        ? 'SQLite installation requires an empty, private, writable directory'
        : 'SQLite storage missing or unsafe. Verify DATABASE_PATH, identity and permissions',
    );
  }
}
