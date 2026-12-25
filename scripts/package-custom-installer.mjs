// Builds Capsio's custom frameless Obsidian Pro Windows installer
// (`Capsio_<version>_windows_x64_setup.exe`) with single-pass Zstd SFX streaming.
//
// Usage:
//   node scripts/package-custom-installer.mjs [--out <path>] [--level <1..19>] [--include-quick-translate]
//   node scripts/package-custom-installer.mjs --preview   # launch live interactive UI preview
//
// By default, omits the optional ~110 MB system-wide `quick-translate` (.NET) helper from the
// offline installer (users download it on demand from OSS when enabling global selection translation).
// Pass `--include-quick-translate` to bundle it statically.
//
// Requires `target/release/capsio.exe` and prepared release-resources (run `pnpm build` /
// `tauri build --no-bundle` or `scripts/build-release.mjs` first).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') {
  throw new Error('Custom Obsidian Pro installer targets Windows x64 only.');
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER_DIR = join(ROOT, 'apps', 'windows-installer');
const STUB_EXE = join(INSTALLER_DIR, 'target', 'release', 'capsio-installer.exe');
const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;

function run(cmd, args, cwd = ROOT) {
  const res = spawnSync(cmd, args, { cwd, stdio: 'inherit', windowsHide: false });
  if (res.error || res.status !== 0) {
    throw new Error(`${cmd} failed: ${res.error?.message ?? res.status}`);
  }
}

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

// 1. Always ensure the lightweight Rust + WebView2 Obsidian Pro stub is up to date.
console.log('Building Capsio Obsidian Pro installer stub...');
run('cargo', ['build', '--release', '--manifest-path', join(INSTALLER_DIR, 'Cargo.toml')]);

if (process.argv.includes('--preview')) {
  console.log('Launching live Obsidian Pro installer interactive preview...');
  run(STUB_EXE, ['--preview']);
  process.exit(0);
}

// 2. Verify compiled Capsio binary & clean engine resources exist.
const capsioExe = join(ROOT, 'target', 'release', 'capsio.exe');
const tectonicExe = join(ROOT, 'src-tauri', 'binaries', 'tectonic-x86_64-pc-windows-msvc.exe');
const includeQuickTranslate = process.argv.includes('--include-quick-translate');
const resourcePairs = [
  ['src-tauri/release-resources/codex', 'engines/codex'],
  ...(includeQuickTranslate
    ? [['src-tauri/release-resources/quick-translate', 'engines/quick-translate']]
    : []),
  ['src-tauri/release-resources/babeldoc', 'engines/pdf-translate'],
  ['src-tauri/release-resources/tectonic-cache', 'engines/latex-cache'],
  ['src-tauri/release-resources/licenses', 'licenses'],
];

for (const required of [capsioExe, tectonicExe, ...resourcePairs.map(([src]) => join(ROOT, src))]) {
  if (!existsSync(required)) {
    throw new Error(`Missing required build payload: ${required}`);
  }
}

// 3. Stage the clean commercial-grade install tree.
const stageDir = join(ROOT, 'target', 'release', 'custom-installer-payload');
console.log(`Staging clean payload tree -> ${stageDir}`);
rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });

cpSync(capsioExe, join(stageDir, 'capsio.exe'));
cpSync(tectonicExe, join(stageDir, 'tectonic.exe'));
for (const [srcRel, dstRel] of resourcePairs) {
  cpSync(join(ROOT, srcRel), join(stageDir, dstRel), { recursive: true });
}

// 4. Pack stub + multithreaded Zstd tar trailer into single Setup EXE.
const releaseDir = join(ROOT, '.release');
mkdirSync(releaseDir, { recursive: true });
const outFile = resolve(
  ROOT,
  argValue('--out') ?? join('.release', `Capsio_${version}_windows_x64_setup.exe`),
);
const level = argValue('--level') ?? '11';

console.log(`Packing Zstd SFX installer (level ${level}) -> ${outFile}`);
run(STUB_EXE, ['--pack', STUB_EXE, stageDir, outFile, '--version', version, '--level', level]);

function sha256File(filePath) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolveHash(hash.digest('hex')));
    stream.on('error', rejectHash);
  });
}

const sizeMb = (statSync(outFile).size / (1024 * 1024)).toFixed(1);
const sha256 = await sha256File(outFile);
const baseName = outFile.split(/[\\/]/).pop();
writeFileSync(join(releaseDir, 'SHA256SUMS_windows_x64.txt'), `${sha256}  ${baseName}\n`);
const licenseTxt = join(ROOT, 'src-tauri/release-resources/licenses/THIRD_PARTY_LICENSES.txt');
if (existsSync(licenseTxt)) {
  cpSync(licenseTxt, join(releaseDir, 'THIRD_PARTY_LICENSES_windows_x64.txt'));
}
rmSync(stageDir, { recursive: true, force: true });

console.log(
  `Custom Obsidian Pro installer ready: ${outFile} (${sizeMb} MB, sha256=${sha256.slice(0, 12)}...)`,
);
