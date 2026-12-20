import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { format, getFileInfo, resolveConfig } from 'prettier';

const expected = `import './setup.js'; // Run before loading the service.
import { Injectable } from '@nestjs/common';
import type { Config } from './config.js';

@Injectable()
export class Example {

  read(value: string): Config | null {

    // Keep this comment with the declaration.
    const text = value.trim();

    try {

      return JSON.parse(text);

    } catch {

      return null;
    }
  }
}
`;
const input = expected.replaceAll('\n\n', '\n').replaceAll('\nimport ', '\n\n\nimport ');
const tests = ['example.spec.ts', 'example.e2e-spec.ts', 'example.test.ts'];

const moduleInput = `@Module({
  imports: [
    ThumbnailModule,

    MulterModule.registerAsync({
      inject: [ConfigService],
      useFactory: UploadService.createMulterOptions,
    }),
  ],

  controllers: [UploadController],

  providers: [UploadService, UploadCleanupService],
  exports: [UploadCleanupService],
})
export class UploadModule {}
`;
const moduleExpected = moduleInput.replaceAll('\n\n', '\n').replace('{}', '{\n}');

const emptyBodies = `class Example {

  constructor() {
  }

  reset() {
  }
}

function initialize() {
}

const noop = () => {
};

const options = {};
`;
const compactBodies = emptyBodies.replace(/\{\n *\}/g, '{}');

it.each(['src/example.ts', 'scripts/example.cjs'])('expands empty bodies in %s without changing empty objects', async filepath => {
  const options = { ...(await resolveConfig(filepath, { editorconfig: true })), filepath };
  expect(await format(compactBodies, options)).toBe(emptyBodies);
  expect(await format(emptyBodies, options)).toBe(emptyBodies);
  const commented = 'class Example { /* keep this comment */ }';
  expect(await format(commented, options)).toContain('/* keep this comment */');
});

it.each(['ts', 'js'])('expands empty constructors in Markdown %s examples', async language => {
  const filepath = 'README.md';
  const options = { ...(await resolveConfig(filepath, { editorconfig: true })), filepath };
  const snippet = '```' + language + '\nclass Example {\n  constructor() {}\n}\n```\n';
  expect(await format(snippet, options)).toBe(snippet.replace('{}', '{\n  }'));
});

it('keeps module metadata compact without changing other objects or arrays', async () => {
  const filepath = 'src/upload/upload.module.ts';
  const options = { ...(await resolveConfig(filepath, { editorconfig: true })), filepath };
  expect(await format(moduleInput, options)).toBe(moduleExpected);
  expect(await format(moduleExpected, options)).toBe(moduleExpected);
  const other = moduleInput.replace('@Module', '@Other').replace('{}', '{\n}');
  expect(await format(other, options)).toBe(other);
});

it('applies consistent spacing to application code and skips test files in Prettier', async () => {
  const filepath = 'src/example.ts';
  const options = { ...(await resolveConfig(filepath, { editorconfig: true })), filepath };
  expect(await format(input, options)).toBe(expected);
  expect(await format(expected, options)).toBe(expected);

  for (const name of [...tests, '__tests__/example.ts', 'tests/helper.ts', 'test/helper.ts']) {
    const file = join('src', name);
    const info = await getFileInfo(file, { ignorePath: '.prettierignore' });
    expect(info.ignored).toBe(true);
    expect((await resolveConfig(file))?.plugins).toBeUndefined();
  }
});

it('fixes application spacing and still reports ordinary lint issues in unformatted tests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'snap-copy-spacing-'));
  const testInput = input + 'export const values = { one: 1, one: 2 };\n';
  try {
    await writeFile(join(root, 'example.ts'), input);
    await writeFile(join(root, 'empty.ts'), compactBodies);
    await writeFile(join(root, 'upload.module.ts'), moduleInput);
    for (const name of tests) {
      await writeFile(join(root, name), testInput);
    }

    const diagnostics = execFileSync(
      process.execPath,
      ['node_modules/oxlint/bin/oxlint', '--config', '.oxlintrc.json', '--fix', '--format=unix', root],
      { encoding: 'utf8', windowsHide: true },
    );
    expect(await readFile(join(root, 'example.ts'), 'utf8')).toBe(expected);
    expect(await readFile(join(root, 'empty.ts'), 'utf8')).toBe(emptyBodies);
    expect(await readFile(join(root, 'upload.module.ts'), 'utf8')).toBe(moduleExpected);
    for (const name of tests) {
      expect(diagnostics).toContain(name);
      expect(await readFile(join(root, name), 'utf8')).toBe(testInput);
    }
  } finally {
    expect(dirname(root)).toBe(resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
  }
});
