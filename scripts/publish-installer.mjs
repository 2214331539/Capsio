// Uploads the installer staged in .release/ (scripts/stage-release.mjs) to the
// public download bucket the website links to: once under the version and once
// under latest/ with a fixed name, plus its SHA256SUMS line. Run on the machine
// that built it:
//   node scripts/build-release.mjs && node scripts/publish-installer.mjs [windows_x64|macos_arm64]
// An installer built elsewhere can be copied into .release/ with its
// SHA256SUMS_<platform>.txt (and update package .sig) and published from here.
// Credentials come from OSS_ACCESS_KEY_ID / OSS_ACCESS_KEY_SECRET, or from the
// [default] section of ~/.ossutilconfig. They are only used to sign requests here.
//
// When the update package is signed (scripts/build-release.mjs), its platform
// is also entered in the preview channel's manifest, updates/preview/latest.json,
// which installed copies check. Another version's platforms are dropped; this
// version's other platform stays. Options:
//   --notes <file>      what's new, shown in the app (default .release/UPDATE_NOTES.md)
//   --rollout <0-100>   share of devices offered the update (default: unchanged, else 100)
//   --manifest-only     only change the manifest's notes or rollout, e.g. --rollout 0 to stop

import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import https from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { signatureV4 } from '../server/src/oss.mjs';

const BUCKET = process.env.DOWNLOAD_BUCKET || 'capsio-download';
const REGION = process.env.DOWNLOAD_REGION || 'cn-hangzhou';
const PREFIX = process.env.DOWNLOAD_PREFIX || 'capsio';
const HOST = `${BUCKET}.oss-${REGION}.aliyuncs.com`;
// Optional custom public host (e.g. downloads.capsio.cloud once ICP filing approves).
const PUBLIC_HOST = (process.env.DOWNLOAD_PUBLIC_HOST || HOST)
  .replace(/^https?:\/\//i, '')
  .replace(/\/+$/, '');
// Optional legacy bucket bridge: while existing installed clients still poll the previous
// bucket, mirror updated manifests (pointing to the new bucket's artifacts) there as well.
const LEGACY_BUCKET = process.env.LEGACY_DOWNLOAD_BUCKET || 'soundingx-download-package';
const LEGACY_REGION = process.env.LEGACY_DOWNLOAD_REGION || 'cn-beijing';
// Aliyun OSS blocks direct public downloads of .apk on default *.aliyuncs.com hosts
// (ApkDownloadForbidden); serve APKs via capsio.cloud/downloads (or a custom OSS CNAME).
const ANDROID_PUBLIC_BASE = (
  process.env.ANDROID_DOWNLOAD_BASE ?? 'https://capsio.cloud/downloads'
).replace(/\/+$/, '');
// The address built into release builds (src-tauri/tauri.updater.conf.json).
const MANIFEST = `${PREFIX}/updates/preview/latest.json`;
// Capsio was called Scientify; copies installed under that name still check this one, so
// every manifest is written there too and those copies update to Capsio.
const RENAMED_MANIFEST = 'scientify/updates/preview/latest.json';
// The website's download buttons point at these names under latest/.
const LATEST = {
  windows_x64: 'Capsio_windows_x64_setup.exe',
  macos_arm64: 'Capsio_macos_arm64.dmg',
  android_arm64: 'Capsio_android_arm64.apk',
};
// The updater's names for the platforms.
const TARGETS = { windows_x64: 'windows-x86_64', macos_arm64: 'darwin-aarch64' };
const ANDROID_MANIFEST = `${PREFIX}/updates/preview/android-latest.json`;
const TYPES = {
  '.exe': 'application/octet-stream',
  '.dmg': 'application/x-apple-diskimage',
  '.apk': 'application/vnd.android.package-archive',
  '.gz': 'application/gzip',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function credentials() {
  if (process.env.OSS_ACCESS_KEY_ID && process.env.OSS_ACCESS_KEY_SECRET)
    return { id: process.env.OSS_ACCESS_KEY_ID, secret: process.env.OSS_ACCESS_KEY_SECRET };
  let text = '';
  try {
    text = readFileSync(join(homedir(), '.ossutilconfig'), 'utf8');
  } catch {
    throw new Error(
      'Set OSS_ACCESS_KEY_ID and OSS_ACCESS_KEY_SECRET, or configure ~/.ossutilconfig.',
    );
  }
  const section = text.split(/^\[/m).find((part) => part.startsWith('default]')) ?? '';
  const value = (name) => section.match(new RegExp(`^${name}\\s*=\\s*(.+)$`, 'mi'))?.[1].trim();
  const id = value('accessKeyID');
  const secret = value('accessKeySecret');
  if (!id || !secret)
    throw new Error('~/.ossutilconfig has no accessKeyID and accessKeySecret under [default].');
  return { id, secret };
}

function legacyCredentials() {
  if (process.env.LEGACY_OSS_ACCESS_KEY_ID && process.env.LEGACY_OSS_ACCESS_KEY_SECRET) {
    return {
      id: process.env.LEGACY_OSS_ACCESS_KEY_ID,
      secret: process.env.LEGACY_OSS_ACCESS_KEY_SECRET,
      bucket: LEGACY_BUCKET,
      region: LEGACY_REGION,
      host: `${LEGACY_BUCKET}.oss-${LEGACY_REGION}.aliyuncs.com`,
    };
  }
  return null;
}

const encode = (value) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
const encodedPath = (key) => key.split('/').map(encode).join('/');

/** A presigned PUT that also signs the public-read ACL (and optional extra x-oss-* headers). */
function signedPut(
  key,
  contentType,
  { id, secret, bucket = BUCKET, region = REGION, host = HOST },
  extraHeaders = {},
) {
  const timestamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const query = {
    'x-oss-credential': `${id}/${timestamp.slice(0, 8)}/${region}/oss/aliyun_v4_request`,
    'x-oss-date': timestamp,
    'x-oss-expires': '3600',
    'x-oss-signature-version': 'OSS4-HMAC-SHA256',
  };
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((name) => `${encode(name)}=${encode(query[name])}`)
    .join('&');
  const headers = {
    ...(contentType ? { 'content-type': contentType } : {}),
    'x-oss-object-acl': 'public-read',
    ...extraHeaders,
  };
  const canonicalHeaders = Object.keys(headers)
    .sort()
    .map((name) => `${name}:${headers[name]}\n`)
    .join('');
  const canonicalRequest = [
    'PUT',
    `/${bucket}/${encodedPath(key)}`,
    canonicalQuery,
    canonicalHeaders,
    '',
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const signature = signatureV4({ secret, timestamp, region, canonicalRequest });
  return {
    url: `https://${host}/${encodedPath(key)}?${canonicalQuery}&x-oss-signature=${signature}`,
    headers,
  };
}

/** Streams a Buffer or local file via native https.request (no undici 5-min headers timeout). */
function streamPut(url, headers, source, size, label) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: 'PUT',
        headers: { ...headers, 'content-length': String(size) },
        timeout: 0,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300) {
            resolve();
          } else {
            reject(
              new Error(`Upload of ${label} failed: HTTP ${res.statusCode} ${text.slice(0, 300)}`),
            );
          }
        });
      },
    );
    req.setTimeout(0);
    req.on('error', reject);
    if (Buffer.isBuffer(source)) {
      req.end(source);
      return;
    }
    const started = Date.now();
    let sent = 0;
    let nextMark = 20;
    const stream = createReadStream(source, { highWaterMark: 256 * 1024 });
    stream.on('error', (err) => {
      req.destroy(err);
      reject(err);
    });
    stream.on('data', (chunk) => {
      sent += chunk.length;
      if (size >= 50 * 1024 * 1024) {
        const pct = Math.floor((sent / size) * 100);
        if (pct >= nextMark) {
          const elapsed = Math.max(0.1, (Date.now() - started) / 1000);
          const mbps = sent / 1024 / 1024 / elapsed;
          console.log(`    ${label}: ${pct}% (${mbps.toFixed(1)} MB/s)`);
          nextMark = Math.floor(pct / 20) * 20 + 20;
        }
      }
    });
    stream.pipe(req);
  });
}

async function headSize(host, key) {
  const check = await fetch(`https://${host}/${encodedPath(key)}`, {
    method: 'HEAD',
    headers: { 'accept-encoding': 'identity' },
  });
  return check.ok ? Number(check.headers.get('content-length')) : -1;
}

async function upload(
  file,
  key,
  keys,
  body = null,
  { verifyPublic = true, skipIfExists = false } = {},
) {
  const host = keys.host ?? HOST;
  const size = Buffer.isBuffer(body) ? body.length : statSync(file).size;
  if (skipIfExists && verifyPublic && (await headSize(host, key)) === size) {
    console.log(
      `  ${host}/${key}  ${(size / 1024 / 1024).toFixed(1)} MB (already on OSS, skipped)`,
    );
    return;
  }
  const type = TYPES[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream';
  const { url, headers } = signedPut(key, type, keys);
  await streamPut(url, headers, Buffer.isBuffer(body) ? body : file, size, key);
  if (verifyPublic) {
    // Anyone must be able to download it, as the website's buttons do.
    // Uncompressed, or OSS answers text types without a length.
    const actual = await headSize(host, key);
    if (actual !== size)
      throw new Error(
        `${key} is not publicly readable at the uploaded size (${actual} != ${size} bytes).`,
      );
  }
  console.log(`  ${host}/${key}  ${(size / 1024 / 1024).toFixed(1)} MB`);
}

/** Server-side OSS copy (zero re-upload bandwidth) for updating latest/ pointers. */
async function copyInOss(sourceKey, destKey, expectedSize, keys, { verifyPublic = true } = {}) {
  const host = keys.host ?? HOST;
  const bucket = keys.bucket ?? BUCKET;
  const { url, headers } = signedPut(destKey, '', keys, {
    'x-oss-copy-source': `/${bucket}/${encodedPath(sourceKey)}`,
  });
  await streamPut(url, headers, Buffer.alloc(0), 0, destKey);
  if (verifyPublic) {
    const actual = await headSize(host, destKey);
    if (actual !== expectedSize)
      throw new Error(
        `${destKey} copy is not publicly readable at ${expectedSize} bytes (got ${actual}).`,
      );
  }
  console.log(
    `  ${host}/${destKey}  (copied server-side, ${(expectedSize / 1024 / 1024).toFixed(1)} MB)`,
  );
}

/** The manifest installed copies check now, or null before the first update. */
async function currentManifest() {
  const response = await fetch(`https://${HOST}/${MANIFEST}`, { cache: 'no-store' });
  if (response.status === 404 || response.status === 403) return null;
  if (!response.ok) throw new Error(`Reading ${MANIFEST} failed: HTTP ${response.status}`);
  return response.json();
}

function option(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

/** Enters `platforms` (updater target → url and signature) for `version` in the manifest. */
async function publishManifest(version, platforms, keys) {
  const current = await currentManifest();
  const same = current?.version === version;
  if (!same && !Object.keys(platforms).length)
    throw new Error(`The manifest is for ${current?.version ?? 'no version'}, not ${version}.`);
  const notesFile = option('--notes') ?? join(directory, 'UPDATE_NOTES.md');
  const notes = existsSync(notesFile)
    ? readFileSync(notesFile, 'utf8').trim()
    : same
      ? current.notes
      : `Capsio ${version}`;
  const rolloutOption = option('--rollout');
  const rollout =
    rolloutOption !== undefined ? Number(rolloutOption) : same ? (current.rollout ?? 100) : 100;
  if (!Number.isInteger(rollout) || rollout < 0 || rollout > 100)
    throw new Error('--rollout takes a whole number from 0 to 100.');
  const manifest = {
    version,
    notes,
    pub_date: same && current.pub_date ? current.pub_date : new Date().toISOString(),
    rollout,
    platforms: { ...(same ? current.platforms : {}), ...platforms },
  };
  const body = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Update manifest (${Object.keys(manifest.platforms).join(', ')}, ${rollout}%):`);
  await upload('latest.json', MANIFEST, keys, body);
  if (RENAMED_MANIFEST !== MANIFEST) await upload('latest.json', RENAMED_MANIFEST, keys, body);
  const legacyKeys = legacyCredentials();
  if (legacyKeys && legacyKeys.bucket !== BUCKET) {
    console.log(`Mirroring update manifest to legacy bucket (${legacyKeys.bucket}):`);
    await upload('latest.json', MANIFEST, legacyKeys, body);
    if (RENAMED_MANIFEST !== MANIFEST)
      await upload('latest.json', RENAMED_MANIFEST, legacyKeys, body);
  }
}

const directory = '.release';
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const keys = credentials();
// Platforms named on the command line (windows_x64, macos_arm64) limit the upload to them.
const only = process.argv
  .slice(2)
  .filter(
    (arg, index, args) =>
      !arg.startsWith('--') && !['--notes', '--rollout'].includes(args[index - 1]),
  );
if (process.argv.includes('--manifest-only')) {
  await publishManifest(version, {}, keys);
  process.exit(0);
}
const staged = readdirSync(directory).filter(
  (name) =>
    /\.(exe|dmg|apk)$/.test(name) &&
    !name.includes('unsigned') &&
    !name.includes('debug') &&
    !name.includes('_update.') &&
    name.includes(version) &&
    (!only.length || only.some((label) => name.includes(label))),
);
if (!staged.length)
  throw new Error(
    `No ${version} installer in ${directory}; run scripts/stage-release.mjs or pnpm android:build first.`,
  );
const updates = {};
for (const name of staged) {
  const label = Object.keys(LATEST).find((item) => name.includes(item));
  if (!label) throw new Error(`Unknown platform in ${name}.`);
  const file = join(directory, name);
  const fileSize = statSync(file).size;
  console.log(`${name} (${(fileSize / 1024 / 1024).toFixed(1)} MB):`);
  const isApk = label === 'android_arm64';
  const verifyApkOnOss = !isApk || !HOST.endsWith('.aliyuncs.com');
  const versionedKey = `${PREFIX}/${version}/${name}`;
  await upload(file, versionedKey, keys, null, {
    verifyPublic: verifyApkOnOss,
    skipIfExists: true,
  });
  const checksumPath = join(directory, `SHA256SUMS_${label}.txt`);
  const altChecksumPath = join(directory, `${name}.sha256`);
  if (existsSync(checksumPath)) {
    await upload(checksumPath, `${PREFIX}/${version}/SHA256SUMS_${label}.txt`, keys);
  } else if (existsSync(altChecksumPath)) {
    await upload(
      'SHA256SUMS.txt',
      `${PREFIX}/${version}/SHA256SUMS_${label}.txt`,
      keys,
      readFileSync(altChecksumPath),
    );
  }
  await copyInOss(versionedKey, `${PREFIX}/latest/${LATEST[label]}`, fileSize, keys, {
    verifyPublic: verifyApkOnOss,
  });
  if (isApk) {
    const manifestPath = join(directory, 'android-latest.json');
    const existing = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {};
    const sha256Line = existsSync(altChecksumPath)
      ? readFileSync(altChecksumPath, 'utf8').trim().split(/\s+/)[0]
      : (existing.sha256 ?? '');
    const apkUrl = `${ANDROID_PUBLIC_BASE}/${encode(name)}`;
    const androidManifest = {
      version,
      apkUrl,
      sha256: sha256Line,
      sizeBytes: statSync(file).size,
      publishedAt: new Date().toISOString(),
      notes:
        existing.notes ||
        `Capsio Android ${version}：支持云端文献/译文同步、划词高亮与快译、系统分享入库、每日推荐流与实验看板。`,
      platforms: {
        'android-aarch64': {
          url: apkUrl,
          sha256: sha256Line,
        },
      },
    };
    const body = Buffer.from(`${JSON.stringify(androidManifest, null, 2)}\n`);
    console.log(`Android update manifest (${version} -> ${apkUrl}):`);
    await upload('android-latest.json', ANDROID_MANIFEST, keys, body);
    const legacyKeys = legacyCredentials();
    if (legacyKeys && legacyKeys.bucket !== BUCKET) {
      console.log(`Mirroring Android manifest to legacy bucket (${legacyKeys.bucket}):`);
      await upload('android-latest.json', ANDROID_MANIFEST, legacyKeys, body);
    }
    continue;
  }
  // Prefer a dedicated lean update package when staged (`_update.exe` / `_update.app.tar.gz`)
  // so in-app auto-updates skip re-downloading ~1.6 GB of unchanged heavy runtimes (numpy/babeldoc).
  const leanUpdate =
    label === 'macos_arm64'
      ? `Capsio_${version}_${label}_update.app.tar.gz`
      : `Capsio_${version}_${label}_update.exe`;
  const defaultUpdate = label === 'macos_arm64' ? `Capsio_${version}_${label}.app.tar.gz` : name;
  const update =
    existsSync(join(directory, leanUpdate)) && existsSync(join(directory, `${leanUpdate}.sig`))
      ? leanUpdate
      : defaultUpdate;
  if (!existsSync(join(directory, `${update}.sig`))) {
    console.log(`  no ${update}.sig: not offered as an update`);
    continue;
  }
  if (update !== name)
    await upload(join(directory, update), `${PREFIX}/${version}/${update}`, keys, null, {
      skipIfExists: true,
    });
  updates[TARGETS[label]] = {
    signature: readFileSync(join(directory, `${update}.sig`), 'utf8').trim(),
    url: `https://${PUBLIC_HOST}/${encodedPath(`${PREFIX}/${version}/${update}`)}`,
  };
}
if (Object.keys(updates).length) await publishManifest(version, updates, keys);
console.log(`Published to https://${PUBLIC_HOST}/${PREFIX}/`);
