// Packages Capsio's heavy runtimes (codex, babeldoc, quick-translate, tectonic-cache) from
// src-tauri/release-resources/ into content-stamped .tar.gz archives under
// .release/runtimes/<target>/ with SHA-256 checksums and a platform manifest.
//
// Usage:
//   node scripts/package-runtimes.mjs [codex] [babeldoc] [quick-translate] [tectonic-cache]
//
// Pair with `node scripts/publish-runtimes.mjs` to upload only changed component
// archives to OSS so lean app updates (~20 MB) never re-download unchanged runtimes.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { targetInfo } from './platform.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RESOURCES = join(ROOT, 'src-tauri', 'release-resources');
const BUCKET = process.env.DOWNLOAD_BUCKET || 'capsio-download';
const REGION = process.env.DOWNLOAD_REGION || 'cn-hangzhou';
const PREFIX = process.env.DOWNLOAD_PREFIX || 'capsio';
const PUBLIC_HOST = (process.env.DOWNLOAD_PUBLIC_HOST || `${BUCKET}.oss-${REGION}.aliyuncs.com`)
  .replace(/^https?:\/\//i, '')
  .replace(/\/+$/, '');

const TAR =
  process.platform === 'win32'
    ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : '/usr/bin/tar';

const TARGET_MAP = {
  windows_x64: 'windows-x86_64',
  macos_arm64: 'darwin-aarch64',
  macos_x64: 'darwin-x86_64',
};

const { label } = targetInfo();
const target = TARGET_MAP[label];
if (!target) throw new Error(`Unsupported runtime packaging target: ${label}`);

function inspectComponent(id) {
  const dir = join(RESOURCES, id);
  if (!existsSync(dir)) return null;
  if (id === 'codex') {
    const manifestPath = join(dir, 'codex-package.json');
    if (!existsSync(manifestPath)) return null;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const version = String(manifest.version || '').trim();
    if (!version) return null;
    return { id, dir, version, stamp: version, tag: version };
  }
  if (id === 'babeldoc') {
    const manifestPath = join(dir, 'capsio-babeldoc.json');
    if (!existsSync(manifestPath)) return null;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const stamp = String(manifest.stamp || '').trim();
    if (!stamp) return null;
    const pkg = (manifest.packages || [])
      .find((entry) => String(entry).startsWith('babeldoc=='))
      ?.slice('babeldoc=='.length);
    const version = manifest.python
      ? `${pkg || stamp.slice(0, 8)} (Python ${manifest.python})`
      : pkg || stamp.slice(0, 8);
    return { id, dir, version, stamp, tag: stamp.slice(0, 12) };
  }
  if (id === 'quick-translate' || id === 'yita') {
    const resolvedDir = existsSync(join(RESOURCES, 'quick-translate'))
      ? join(RESOURCES, 'quick-translate')
      : join(RESOURCES, 'yita');
    const candidates =
      process.platform === 'win32'
        ? ['capsio-translate.exe', 'Yita.Desktop.exe']
        : ['capsio-translate', 'Yita.Desktop'];
    const exe = candidates.map((name) => join(resolvedDir, name)).find((p) => existsSync(p));
    const stampPath = join(resolvedDir, 'capsio-source.sha256');
    if (!exe || !existsSync(stampPath)) return null;
    const stamp = readFileSync(stampPath, 'utf8').trim();
    if (!stamp) return null;
    return {
      id: 'quick-translate',
      dir: resolvedDir,
      version: stamp.slice(0, 10),
      stamp,
      tag: stamp.slice(0, 12),
    };
  }
  if (id === 'tectonic-cache') {
    const seedPath = join(dir, 'seed.json');
    if (!existsSync(seedPath)) return null;
    const seed = JSON.parse(readFileSync(seedPath, 'utf8'));
    if (seed.complete !== true || !seed.key) return null;
    const version = String(seed.version || seed.key.slice(0, 8)).trim();
    return { id, dir, version, stamp: String(seed.key).trim(), tag: String(seed.key).slice(0, 12) };
  }
  throw new Error(`Unknown runtime component: ${id}`);
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

const ALL_IDS = ['codex', 'babeldoc', 'quick-translate', 'tectonic-cache'];
const requested = process.argv
  .slice(2)
  .filter((arg) => !arg.startsWith('--'))
  .map((arg) => (arg === 'yita' ? 'quick-translate' : arg));
const force = process.argv.includes('--force');
const selected = requested.length ? requested : ALL_IDS;
for (const id of selected) {
  if (!ALL_IDS.includes(id)) throw new Error(`Unknown runtime id: ${id}`);
}

const outRoot = join(ROOT, '.release', 'runtimes');
const targetDir = join(outRoot, target);
mkdirSync(targetDir, { recursive: true });
const manifestPath = join(outRoot, `manifest-${target}.json`);
const previous = existsSync(manifestPath)
  ? JSON.parse(readFileSync(manifestPath, 'utf8'))
  : { schemaVersion: 1, target, components: {} };
const components = { ...(previous.components || {}) };

for (const id of selected) {
  const info = inspectComponent(id);
  if (!info) {
    console.warn(`Skipping ${id}: not prepared in src-tauri/release-resources/${id}`);
    continue;
  }
  const safeTag = info.tag.replace(/[^a-zA-Z0-9._-]/g, '_');
  const filename = `${id}-${safeTag}.tar.gz`;
  const archive = join(targetDir, filename);
  const prev = components[id];
  if (!force && prev?.stamp === info.stamp && prev?.filename === filename && existsSync(archive)) {
    console.log(
      `  ${id}: unchanged (${info.version}, ${(prev.sizeBytes / 1024 / 1024).toFixed(1)} MB)`,
    );
    continue;
  }
  console.log(`Packaging ${id} (${info.version}) -> ${filename} ...`);
  const pack = spawnSync(TAR, ['-czf', archive, '-C', info.dir, '.'], {
    stdio: 'inherit',
    windowsHide: true,
  });
  if (pack.error || pack.status !== 0) {
    throw new Error(`Failed to package ${id}: ${pack.error?.message ?? pack.status}`);
  }
  const sizeBytes = statSync(archive).size;
  const sha256 = sha256File(archive);
  const key = `${PREFIX}/runtimes/${target}/${filename}`;
  components[id] = {
    version: info.version,
    stamp: info.stamp,
    filename,
    key,
    url: `https://${PUBLIC_HOST}/${key}`,
    sha256,
    sizeBytes,
  };
  console.log(
    `  ${id}: ${(sizeBytes / 1024 / 1024).toFixed(1)} MB  sha256=${sha256.slice(0, 12)}...`,
  );
}

const result = {
  schemaVersion: 1,
  target,
  updatedAt: new Date().toISOString(),
  components,
};
writeFileSync(manifestPath, `${JSON.stringify(result, null, 2)}\n`);
console.log(`Wrote ${manifestPath}`);
