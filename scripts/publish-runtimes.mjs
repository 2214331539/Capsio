// Uploads packaged heavy runtime archives from .release/runtimes/<target>/ to
// Aliyun OSS (`capsio-download` in `cn-hangzhou` by default) and merges them
// into `capsio/runtimes/manifest.json`.
//
// Existing archives already on OSS at the exact uploaded byte size are skipped
// via HEAD, so bumping only Codex uploads only Codex (~100 MB) and never
// re-uploads BabelDOC/NumPy.
//
// Usage:
//   node scripts/publish-runtimes.mjs [windows-x86_64|darwin-aarch64]

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { signatureV4 } from '../server/src/oss.mjs';
import { targetInfo } from './platform.mjs';

const BUCKET = process.env.DOWNLOAD_BUCKET || 'capsio-download';
const REGION = process.env.DOWNLOAD_REGION || 'cn-hangzhou';
const PREFIX = process.env.DOWNLOAD_PREFIX || 'capsio';
const HOST = `${BUCKET}.oss-${REGION}.aliyuncs.com`;
const PUBLIC_HOST = (process.env.DOWNLOAD_PUBLIC_HOST || HOST)
  .replace(/^https?:\/\//i, '')
  .replace(/\/+$/, '');
const MANIFEST_KEY = `${PREFIX}/runtimes/manifest.json`;

const TARGET_MAP = {
  windows_x64: 'windows-x86_64',
  macos_arm64: 'darwin-aarch64',
  macos_x64: 'darwin-x86_64',
};

function credentials() {
  if (process.env.OSS_ACCESS_KEY_ID && process.env.OSS_ACCESS_KEY_SECRET)
    return { id: process.env.OSS_ACCESS_KEY_ID, secret: process.env.OSS_ACCESS_KEY_SECRET };
  const text = readFileSync(join(homedir(), '.ossutilconfig'), 'utf8');
  const section = text.split(/^\[/m).find((part) => part.startsWith('default]')) ?? '';
  const value = (name) => section.match(new RegExp(`^${name}\\s*=\\s*(.+)$`, 'mi'))?.[1].trim();
  const id = value('accessKeyID');
  const secret = value('accessKeySecret');
  if (!id || !secret) {
    throw new Error(
      'Set OSS_ACCESS_KEY_ID and OSS_ACCESS_KEY_SECRET, or configure ~/.ossutilconfig.',
    );
  }
  return { id, secret };
}

const encode = (value) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
const encodedPath = (key) => key.split('/').map(encode).join('/');

function signedPut(key, contentType, { id, secret }) {
  const timestamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const query = {
    'x-oss-credential': `${id}/${timestamp.slice(0, 8)}/${REGION}/oss/aliyun_v4_request`,
    'x-oss-date': timestamp,
    'x-oss-expires': '3600',
    'x-oss-signature-version': 'OSS4-HMAC-SHA256',
  };
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((name) => `${encode(name)}=${encode(query[name])}`)
    .join('&');
  const headers = { 'content-type': contentType, 'x-oss-object-acl': 'public-read' };
  const canonicalHeaders = Object.keys(headers)
    .sort()
    .map((name) => `${name}:${headers[name]}\n`)
    .join('');
  const canonicalRequest = [
    'PUT',
    `/${BUCKET}/${encodedPath(key)}`,
    canonicalQuery,
    canonicalHeaders,
    '',
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const signature = signatureV4({ secret, timestamp, region: REGION, canonicalRequest });
  return {
    url: `https://${HOST}/${encodedPath(key)}?${canonicalQuery}&x-oss-signature=${signature}`,
    headers,
  };
}

async function alreadyUploaded(key, expectedBytes) {
  const head = await fetch(`https://${HOST}/${encodedPath(key)}`, {
    method: 'HEAD',
    headers: { 'accept-encoding': 'identity' },
  });
  return head.ok && Number(head.headers.get('content-length')) === expectedBytes;
}

async function uploadBuffer(key, contentType, body, keys) {
  const { url, headers } = signedPut(key, contentType, keys);
  const response = await fetch(url, { method: 'PUT', headers, body });
  if (!response.ok) {
    throw new Error(
      `Upload of ${key} failed: HTTP ${response.status} ${(await response.text()).slice(0, 300)}`,
    );
  }
  const ok = await alreadyUploaded(key, body.length);
  if (!ok) throw new Error(`${key} is not publicly readable at ${body.length} bytes.`);
  console.log(`  uploaded ${key} (${(body.length / 1024 / 1024).toFixed(1)} MB)`);
}

async function fetchCurrentManifest() {
  const response = await fetch(`https://${HOST}/${encodedPath(MANIFEST_KEY)}`, {
    cache: 'no-store',
  });
  if (response.status === 404 || response.status === 403) {
    return { schemaVersion: 1, targets: {} };
  }
  if (!response.ok) throw new Error(`Reading ${MANIFEST_KEY} failed: HTTP ${response.status}`);
  return response.json();
}

const defaultTarget = TARGET_MAP[targetInfo().label];
const target = process.argv.slice(2).find((arg) => !arg.startsWith('--')) || defaultTarget;
const manifestPath = join('.release', 'runtimes', `manifest-${target}.json`);
if (!existsSync(manifestPath)) {
  throw new Error(`Missing ${manifestPath}. Run "node scripts/package-runtimes.mjs" first.`);
}

const local = JSON.parse(readFileSync(manifestPath, 'utf8'));
const keys = credentials();
const publishedTarget = {};

for (const [id, entry] of Object.entries(local.components || {})) {
  const archive = join('.release', 'runtimes', target, entry.filename);
  if (!existsSync(archive)) throw new Error(`Missing runtime archive: ${archive}`);
  const key = entry.key || `${PREFIX}/runtimes/${target}/${entry.filename}`;
  const body = readFileSync(archive);
  if (await alreadyUploaded(key, body.length)) {
    console.log(`  skipped ${key} (already on OSS, ${(body.length / 1024 / 1024).toFixed(1)} MB)`);
  } else {
    await uploadBuffer(key, 'application/gzip', body, keys);
  }
  publishedTarget[id] = {
    version: entry.version,
    stamp: entry.stamp,
    url: `https://${PUBLIC_HOST}/${encodedPath(key)}`,
    sha256: entry.sha256,
    sizeBytes: body.length,
  };
}

const remote = await fetchCurrentManifest();
const merged = {
  schemaVersion: 1,
  updatedAt: new Date().toISOString(),
  targets: {
    ...(remote.targets || {}),
    [target]: {
      ...(remote.targets?.[target] || {}),
      ...publishedTarget,
    },
  },
};
const manifestBody = Buffer.from(`${JSON.stringify(merged, null, 2)}\n`);
await uploadBuffer(MANIFEST_KEY, 'application/json; charset=utf-8', manifestBody, keys);
console.log(`Runtime manifest published: https://${PUBLIC_HOST}/${MANIFEST_KEY}`);
