import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { format, getFileInfo, resolveConfig } from 'prettier';

const expected = `import { Injectable } from '@nestjs/common';

@Injectable()
export class Example {

  read(value: string) {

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
const input = expected.replaceAll('\n\n', '\n');
const tests = ['example.spec.ts', 'example.e2e-spec.ts', 'example.test.ts'];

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
    for (const name of tests) {
      await writeFile(join(root, name), testInput);
    }

    const diagnostics = execFileSync(
      process.execPath,
      ['node_modules/oxlint/bin/oxlint', '--config', '.oxlintrc.json', '--fix', '--format=unix', root],
      { encoding: 'utf8', windowsHide: true },
    );
    expect(await readFile(join(root, 'example.ts'), 'utf8')).toBe(expected);
    for (const name of tests) {
      expect(diagnostics).toContain(name);
      expect(await readFile(join(root, name), 'utf8')).toBe(testInput);
    }
  } finally {
    expect(dirname(root)).toBe(resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
  }
});
