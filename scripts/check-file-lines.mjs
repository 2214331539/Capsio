// CI guardrail against giant-file regressions: every production source file under
// `src/`, `src-tauri/src/`, `crates/`, and `server/src/` must stay <= 1000 non-test lines,
// while legacy files in GRANDFATHERED are strictly ratcheted (may only shrink, never grow).

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_PROD_LINES = 1000;
const ROOTS = ['src', 'src-tauri/src', 'crates', 'server/src'];
const EXTENSIONS = /\.(?:ts|tsx|rs|mjs|js|py)$/;
const SKIP_PATH =
  /(?:\.test\.|\.spec\.|__tests__|[\\/]generated[\\/]|[\\/]node_modules[\\/]|[\\/]target[\\/]|[\\/]testing[\\/]|[\\/]tests\.rs$|[\\/]__pycache__[\\/]|(?:^|[\\/])test_[^\\/]+\.py$|_test\.py$)/;

// Remaining legacy files over 1000 lines: ratcheted so they can only shrink.
// Remove entries here as each file is refactored below MAX_PROD_LINES.
export const GRANDFATHERED = {
  'crates/capsio-sync/src/lib.rs': 1644,
  'crates/capsio-sync/src/store.rs': 1423,
  'src-tauri/src/agent/tools.rs': 1183,
  'server/src/autobug/store.mjs': 1167,
};

export function countProductionLines(relPath, content) {
  const lines = content.split(/\r?\n/);
  if (relPath.endsWith('.rs')) {
    const testIdx = lines.findIndex((line) => /^\s*#\[cfg\(test\)\]/.test(line));
    if (testIdx !== -1) return testIdx;
  }
  return lines.length;
}

export function checkWorkspaceFileLines(
  rootDir,
  { maxLines = MAX_PROD_LINES, grandfathered = GRANDFATHERED } = {},
) {
  const violations = [];
  const shrinkHints = [];

  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (SKIP_PATH.test(full)) continue;
      if (entry.isDirectory()) {
        walk(full);
      } else if (EXTENSIONS.test(entry.name)) {
        const rel = relative(rootDir, full).replace(/\\/g, '/');
        const lines = countProductionLines(rel, readFileSync(full, 'utf8'));
        const limit = grandfathered[rel] ?? maxLines;
        if (lines > limit) {
          violations.push({ file: rel, lines, limit });
        } else if (rel in grandfathered && lines <= maxLines) {
          shrinkHints.push({ file: rel, lines });
        }
      }
    }
  }

  for (const sub of ROOTS) {
    walk(join(rootDir, sub));
  }
  return { violations, shrinkHints };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const { violations, shrinkHints } = checkWorkspaceFileLines(rootDir);
  if (shrinkHints.length) {
    console.log('Files now below 1000 lines (can be removed from GRANDFATHERED):');
    for (const item of shrinkHints) console.log(`  - ${item.file}: ${item.lines} lines`);
  }
  if (violations.length) {
    console.error(`File line-count guardrail failed (max ${MAX_PROD_LINES} production lines):`);
    for (const v of violations) {
      console.error(`  - ${v.file}: ${v.lines} lines (limit ${v.limit})`);
    }
    process.exit(1);
  }
  console.log(
    `File line-count check passed (<= ${MAX_PROD_LINES} prod lines across all non-grandfathered files).`,
  );
}
