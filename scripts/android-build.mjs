import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const androidAppDir = join(root, 'apps', 'android');
const androidTauriDir = join(androidAppDir, 'src-tauri');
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

const nativeTemplateDir = join(androidAppDir, 'native');

function syncNativeTemplates() {
  const androidMain = join(androidTauriDir, 'gen', 'android', 'app', 'src', 'main');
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
  console.log('Synced native Android Share Intent templates (AndroidManifest.xml, MainActivity.kt).');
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

if (mode === 'build') {
  if (!existsSync(join(androidTauriDir, 'gen', 'android'))) {
    console.log('Android Gradle project not initialized yet; running `pnpm tauri android init`...');
    run(pnpmCmd, ['tauri', 'android', 'init'], androidAppDir);
  }
  syncNativeTemplates();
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
  const findApk = (dir) => {
    if (!existsSync(dir)) return null;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        const hit = findApk(full);
        if (hit) return hit;
      } else if (entry.name.endsWith('.apk')) {
        return full;
      }
    }
    return null;
  };
  const apkPath = findApk(apkRoot);
  if (apkPath) {
    mkdirSync(releaseDir, { recursive: true });
    const outName = debugFlag
      ? 'Capsio_0.6.0-alpha.6_android_arm64_debug.apk'
      : 'Capsio_0.6.0-alpha.6_android_arm64_release.apk';
    const dst = join(releaseDir, outName);
    copyFileSync(apkPath, dst);
    console.log(`Android APK ready: ${dst}`);
  }
  process.exit(0);
}

console.error(`Unknown mode: ${mode}. Use 'init' or 'build' [--debug] [--all-targets].`);
process.exit(1);
