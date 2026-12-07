import { createHash, randomBytes } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const androidAppDir = join(root, 'apps', 'android');
const androidTauriDir = join(androidAppDir, 'src-tauri');
const nativeTemplateDir = join(androidAppDir, 'native');
const releaseDir = join(root, '.release');

const ANDROID_HOME = process.env.ANDROID_HOME || 'D:\\Android';
const JAVA_HOME = process.env.JAVA_HOME || 'D:\\Java';

function detectNdkHome(sdkRoot) {
  if (process.env.NDK_HOME && existsSync(process.env.NDK_HOME)) return process.env.NDK_HOME;
  const ndkRoot = join(sdkRoot, 'ndk');
  if (!existsSync(ndkRoot)) return '';
  const versions = readdirSync(ndkRoot).sort();
  // Prefer NDK 27 LTS for Tauri 2 + Android 15/16 compatibility.
  const preferred = versions.find((v) => v.startsWith('27.')) ?? versions.at(-1);
  return preferred ? join(ndkRoot, preferred) : '';
}

function detectBuildToolsBin(sdkRoot, toolName) {
  const btRoot = join(sdkRoot, 'build-tools');
  if (!existsSync(btRoot)) return null;
  const versions = readdirSync(btRoot).sort().reverse();
  const suffix = process.platform === 'win32' ? '.bat' : '';
  for (const version of versions) {
    const candidate = join(btRoot, version, `${toolName}${suffix}`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const NDK_HOME = detectNdkHome(ANDROID_HOME);
if (!existsSync(ANDROID_HOME) || !NDK_HOME) {
  console.error(`Android SDK/NDK not found. ANDROID_HOME=${ANDROID_HOME}, NDK_HOME=${NDK_HOME}`);
  process.exit(1);
}

const env = {
  ...process.env,
  ANDROID_HOME,
  ANDROID_SDK_ROOT: ANDROID_HOME,
  NDK_HOME,
  JAVA_HOME,
  PATH: `${join(JAVA_HOME, 'bin')};${join(ANDROID_HOME, 'platform-tools')};${process.env.PATH ?? ''}`,
};

const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const mode = process.argv[2] || 'build';
const debugFlag = process.argv.includes('--debug');
const forceFlag = process.argv.includes('--force');
const targetArg = process.argv.includes('--all-targets') ? [] : ['--target', 'aarch64'];

function run(command, args, cwd) {
  console.log(`> ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, {
    cwd,
    env,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function readAppVersion() {
  const conf = JSON.parse(readFileSync(join(androidTauriDir, 'tauri.conf.json'), 'utf8'));
  return String(conf.version || '0.6.0');
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function syncNativeTemplates() {
  const androidAppGradleDir = join(androidTauriDir, 'gen', 'android', 'app');
  const androidMain = join(androidAppGradleDir, 'src', 'main');
  if (!existsSync(androidMain)) return;
  const manifestSrc = join(nativeTemplateDir, 'AndroidManifest.xml');
  if (existsSync(manifestSrc)) {
    copyFileSync(manifestSrc, join(androidMain, 'AndroidManifest.xml'));
  }
  const activitySrc = join(nativeTemplateDir, 'MainActivity.kt');
  const activityDstDir = join(androidMain, 'java', 'com', 'capsio', 'mobile');
  if (existsSync(activitySrc) && existsSync(activityDstDir)) {
    copyFileSync(activitySrc, join(activityDstDir, 'MainActivity.kt'));
  }
  const gradleSrc = join(nativeTemplateDir, 'build.gradle.kts');
  if (existsSync(gradleSrc)) {
    copyFileSync(gradleSrc, join(androidAppGradleDir, 'build.gradle.kts'));
  }
  const resSrc = join(nativeTemplateDir, 'res');
  const resDst = join(androidMain, 'res');
  if (existsSync(resSrc) && existsSync(resDst)) {
    // Remove stale default Android robot drawables from `tauri android init`
    rmSync(join(resDst, 'drawable', 'ic_launcher_background.xml'), { force: true });
    rmSync(join(resDst, 'drawable-v24', 'ic_launcher_foreground.xml'), { force: true });
    cpSync(resSrc, resDst, { recursive: true, force: true });
  }
  console.log(
    'Synced native Android templates (AndroidManifest.xml, MainActivity.kt, build.gradle.kts, launcher icons).',
  );
}

function generateLocalKeystore() {
  const keystorePath = join(androidAppDir, 'release-keystore.jks');
  const propsPath = join(androidAppDir, 'keystore.properties');
  if (existsSync(keystorePath) && !forceFlag) {
    console.log(`Keystore already exists: ${keystorePath} (pass --force to regenerate).`);
    return;
  }
  const keytool = join(JAVA_HOME, 'bin', process.platform === 'win32' ? 'keytool.exe' : 'keytool');
  const password = randomBytes(18).toString('base64url');
  const alias = 'capsio-release';
  const result = spawnSync(
    keytool,
    [
      '-genkeypair',
      '-v',
      '-storetype',
      'PKCS12',
      '-keystore',
      keystorePath,
      '-alias',
      alias,
      '-keyalg',
      'RSA',
      '-keysize',
      '4096',
      '-validity',
      '10000',
      '-storepass',
      password,
      '-keypass',
      password,
      '-dname',
      'CN=Capsio Mobile, OU=Research, O=Capsio, L=Beijing, S=Beijing, C=CN',
    ],
    { cwd: androidAppDir, env, stdio: 'inherit' },
  );
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
  writeFileSync(
    propsPath,
    [
      '# Local Android release signing config (gitignored — NEVER commit!)',
      'storeFile=release-keystore.jks',
      `storePassword=${password}`,
      `keyAlias=${alias}`,
      `keyPassword=${password}`,
      '',
    ].join('\n'),
    'utf8',
  );
  console.log(`Generated release keystore: ${keystorePath}`);
  console.log(`Wrote gitignored signing config: ${propsPath}`);
}

function hasReleaseSigning() {
  return (
    existsSync(join(androidAppDir, 'keystore.properties')) ||
    (Boolean(process.env.CAPSIO_ANDROID_KEYSTORE) &&
      Boolean(process.env.CAPSIO_ANDROID_KEYSTORE_PASSWORD) &&
      Boolean(process.env.CAPSIO_ANDROID_KEY_ALIAS) &&
      Boolean(process.env.CAPSIO_ANDROID_KEY_PASSWORD))
  );
}

if (mode === 'init') {
  run(pnpmCmd, ['tauri', 'android', 'init'], androidAppDir);
  syncNativeTemplates();
  process.exit(0);
}

if (mode === 'sync-native') {
  syncNativeTemplates();
  process.exit(0);
}

if (mode === 'keygen') {
  generateLocalKeystore();
  process.exit(0);
}

if (mode === 'build') {
  if (!existsSync(join(androidTauriDir, 'gen', 'android'))) {
    console.log('Android Gradle project not initialized yet; running `pnpm tauri android init`...');
    run(pnpmCmd, ['tauri', 'android', 'init'], androidAppDir);
  }
  syncNativeTemplates();

  const signedRelease = !debugFlag && hasReleaseSigning();
  if (!debugFlag && !signedRelease) {
    console.warn(
      'Warning: No Android release keystore configured. Run `pnpm android:keygen` or set CAPSIO_ANDROID_KEYSTORE* env vars to produce a signed APK.',
    );
  }

  const args = [
    'tauri',
    'android',
    'build',
    '--apk',
    ...(debugFlag ? ['--debug'] : []),
    ...targetArg,
  ];
  run(pnpmCmd, args, androidAppDir);

  const apkRoot = join(androidTauriDir, 'gen', 'android', 'app', 'build', 'outputs', 'apk');
  const expectedKind = debugFlag ? 'debug' : 'release';
  const collectApks = (dir, out = []) => {
    if (!existsSync(dir)) return out;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) collectApks(full, out);
      else if (entry.name.endsWith('.apk')) out.push(full);
    }
    return out;
  };
  const apks = collectApks(apkRoot);
  const apkPath =
    apks.find(
      (p) =>
        p.toLowerCase().includes(expectedKind) &&
        (!signedRelease || !p.toLowerCase().includes('unsigned')),
    ) ??
    apks.find((p) => p.toLowerCase().includes(expectedKind)) ??
    apks[0];

  if (apkPath) {
    const version = readAppVersion();
    mkdirSync(releaseDir, { recursive: true });
    const suffix = debugFlag
      ? 'debug'
      : apkPath.toLowerCase().includes('unsigned')
        ? 'release_unsigned'
        : 'release';
    const outName = `Capsio_${version}_android_arm64_${suffix}.apk`;
    const dst = join(releaseDir, outName);
    copyFileSync(apkPath, dst);
    const sha256 = sha256File(dst);
    const sizeMb = (statSync(dst).size / (1024 * 1024)).toFixed(2);
    writeFileSync(`${dst}.sha256`, `${sha256}  ${outName}\n`, 'utf8');

    if (suffix === 'release') {
      const apksigner = detectBuildToolsBin(ANDROID_HOME, 'apksigner');
      if (apksigner) {
        run(apksigner, ['verify', '--print-certs', dst], releaseDir);
      }
      const baseUrl = (
        process.env.CAPSIO_ANDROID_DOWNLOAD_BASE ||
        'https://soundingx-download-package.oss-cn-beijing.aliyuncs.com/capsio/updates/preview'
      ).replace(/\/+$/, '');
      const manifest = {
        version,
        apkUrl: `${baseUrl}/${outName}`,
        sha256,
        sizeBytes: statSync(dst).size,
        publishedAt: new Date().toISOString(),
        notes:
          process.env.CAPSIO_ANDROID_RELEASE_NOTES ||
          `Capsio Android ${version}：支持云端文献/译文同步、划词高亮与快译、系统分享入库、每日推荐流与实验看板。`,
        platforms: {
          'android-aarch64': {
            url: `${baseUrl}/${outName}`,
            sha256,
          },
        },
      };
      const manifestPath = join(releaseDir, 'android-latest.json');
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      console.log(`Android update manifest ready: ${manifestPath}`);
    }

    console.log(`Android APK ready: ${dst} (${sizeMb} MB, sha256=${sha256.slice(0, 12)}…)`);
  }
  process.exit(0);
}

console.error(
  `Unknown mode: ${mode}. Use 'init', 'sync-native', 'keygen' [--force], or 'build' [--debug] [--all-targets].`,
);
process.exit(1);
