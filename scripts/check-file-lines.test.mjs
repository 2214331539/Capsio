import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkWorkspaceFileLines, countProductionLines } from './check-file-lines.mjs';

test('countProductionLines stops at #[cfg(test)] for Rust files', () => {
  const rust = [
    'fn a() {}',
    'fn b() {}',
    '#[cfg(test)]',
    'mod tests {',
    '  // lots of tests',
    '}',
  ].join('\n');
  assert.equal(countProductionLines('src-tauri/src/foo.rs', rust), 2);
  assert.equal(countProductionLines('src/foo.ts', rust), 6);
});

test('checkWorkspaceFileLines flags oversized files and enforces grandfathered ratchets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'capsio-lines-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'src-tauri', 'src'), { recursive: true });
    mkdirSync(join(dir, 'crates'), { recursive: true });
    mkdirSync(join(dir, 'server', 'src'), { recursive: true });

    writeFileSync(join(dir, 'src', 'ok.ts'), 'const x = 1;\n'.repeat(10));
    writeFileSync(join(dir, 'src', 'ok.test.ts'), 'const x = 1;\n'.repeat(200));
    writeFileSync(join(dir, 'src', 'big.ts'), 'const x = 1;\n'.repeat(25));
    writeFileSync(join(dir, 'src-tauri', 'src', 'big_runner.py'), 'x = 1\n'.repeat(25));
    writeFileSync(join(dir, 'src-tauri', 'src', 'test_runner.py'), 'x = 1\n'.repeat(200));
    writeFileSync(join(dir, 'server', 'src', 'legacy.mjs'), 'const y = 2;\n'.repeat(28));

    const res = checkWorkspaceFileLines(dir, {
      maxLines: 20,
      grandfathered: { 'server/src/legacy.mjs': 25 },
    });
    assert.deepEqual(res.violations.map((v) => v.file).sort(), [
      'server/src/legacy.mjs',
      'src-tauri/src/big_runner.py',
      'src/big.ts',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
