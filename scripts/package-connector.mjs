import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const extDir = join(root, 'extensions', 'browser-connector');
const iconsDir = join(extDir, 'icons');
const releaseDir = join(root, '.release');

const PNG_MAGIC = '89504e470d0a1a0a';

function extractIcoPngFrames(icoPath) {
  const buf = readFileSync(icoPath);
  if (buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) {
    throw new Error(`Expected ICO format at ${icoPath}`);
  }
  const count = buf.readUInt16LE(4);
  const frames = new Map();
  for (let i = 0; i < count; i++) {
    const offset = 6 + 16 * i;
    const size = buf[offset] || 256;
    const length = buf.readUInt32LE(offset + 8);
    const start = buf.readUInt32LE(offset + 12);
    const slice = buf.subarray(start, start + length);
    if (slice.subarray(0, 8).toString('hex') === PNG_MAGIC) {
      frames.set(size, slice);
    }
  }
  return frames;
}

function writeIconIfChanged(filePath, bytes) {
  if (!existsSync(filePath) || !readFileSync(filePath).equals(bytes)) {
    writeFileSync(filePath, bytes);
  }
}

function prepareExtensionIcons() {
  mkdirSync(iconsDir, { recursive: true });
  const icoPath = join(root, 'src-tauri', 'icons', 'source', 'capsio.ico');
  const frames = extractIcoPngFrames(icoPath);

  const sources = [
    [16, frames.get(16)],
    [32, frames.get(32) || readFileSync(join(root, 'src-tauri', 'icons', '32x32.png'))],
    [48, frames.get(48) || readFileSync(join(root, 'src-tauri', 'icons', '64x64.png'))],
    [128, readFileSync(join(root, 'src-tauri', 'icons', '128x128.png'))],
  ];

  for (const [size, bytes] of sources) {
    if (!bytes || bytes.subarray(0, 8).toString('hex') !== PNG_MAGIC) {
      throw new Error(`Missing valid ${size}px PNG icon frame for browser connector.`);
    }
    writeIconIfChanged(join(iconsDir, `icon-${size}.png`), bytes);
  }
}

const RUNTIME_FILES = [
  'icons/icon-16.png',
  'icons/icon-32.png',
  'icons/icon-48.png',
  'icons/icon-128.png',
  'src/background.js',
  'src/connector-client.js',
  'src/extractors.js',
  'src/folder-tree.js',
  'src/page-snapshot.js',
  'src/popup.html',
  'src/popup.css',
  'src/popup.js',
  'PRIVACY.md',
];

async function buildArchive(manifest, outputPath) {
  const zip = new JSZip();
  zip.file('manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
  for (const rel of RUNTIME_FILES) {
    const abs = join(extDir, rel);
    if (!existsSync(abs)) {
      throw new Error(`Missing required extension file: ${rel}`);
    }
    zip.file(rel, readFileSync(abs));
  }
  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
  });
  writeFileSync(outputPath, buffer);
  return buffer.byteLength;
}

async function main() {
  prepareExtensionIcons();

  const manifestPath = join(extDir, 'manifest.json');
  const chromeManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const version = chromeManifest.version || '0.1.0';

  mkdirSync(releaseDir, { recursive: true });

  const chromeZip = join(releaseDir, `Capsio_Browser_Connector_v${version}_chrome_edge.zip`);
  const chromeSize = await buildArchive(chromeManifest, chromeZip);

  const firefoxManifest = {
    ...chromeManifest,
    background: {
      scripts: ['src/background.js'],
      type: 'module',
    },
    browser_specific_settings: {
      gecko: {
        id: 'connector@capsio.app',
        strict_min_version: '140.0',
        data_collection_permissions: {
          required: ['websiteContent', 'browsingActivity'],
        },
      },
    },
  };
  const firefoxZip = join(releaseDir, `Capsio_Browser_Connector_v${version}_firefox.zip`);
  const firefoxSize = await buildArchive(firefoxManifest, firefoxZip);

  console.log(`Browser Connector v${version} packaged:`);
  console.log(`  Chrome / Edge: ${chromeZip} (${(chromeSize / 1024).toFixed(1)} KB)`);
  console.log(`  Firefox AMO:   ${firefoxZip} (${(firefoxSize / 1024).toFixed(1)} KB)`);
}

await main();
