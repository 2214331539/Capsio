// Builds this computer's installer for release: with the preview channel's
// update address (src-tauri/tauri.updater.conf.json) and signed with the
// update key, so installed copies can update themselves. Then stages it in
// .release/ for scripts/publish-installer.mjs.
//
//   node scripts/build-release.mjs          # full offline installer (+ signed updater)
//   node scripts/build-release.mjs --lean   # ~20 MB lean updater package (no bundled runtimes)
//   node scripts/build-release.mjs --both   # builds full installer first, then lean updater package
//
// The key is ~/.tauri/capsio-updater.key (machines set up before the rename
// keep it as scientify-updater.key); its public half is in tauri.conf.json.
// Its password comes from TAURI_SIGNING_PRIVATE_KEY_PASSWORD, or on Windows
// from the .password.dpapi file beside the key. Without the key installed
// copies can no longer be updated: keep a copy somewhere safe.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const keyName =
  ['capsio', 'scientify'].find((name) =>
    existsSync(join(homedir(), '.tauri', `${name}-updater.key`)),
  ) ?? 'capsio';
const key = join(homedir(), '.tauri', `${keyName}-updater.key`);
const passwordFile = join(homedir(), '.tauri', `${keyName}-updater.password.dpapi`);
const mac = process.platform === 'darwin';
const leanOnly = process.argv.includes('--lean');
const buildBoth = process.argv.includes('--both');
const forceNsis = process.argv.includes('--nsis');

if (!existsSync(key)) throw new Error(`No update signing key at ${key}.`);

function password() {
  if (process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD !== undefined)
    return process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
  if (process.platform !== 'win32' || !existsSync(passwordFile))
    throw new Error('Set TAURI_SIGNING_PRIVATE_KEY_PASSWORD to the update key password.');
  const script =
    'Add-Type -AssemblyName System.Security; [Console]::Out.Write([Text.Encoding]::UTF8.GetString(' +
    '[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($env:CAPSIO_KEY_PASSWORD_FILE), $null, "CurrentUser")))';
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, CAPSIO_KEY_PASSWORD_FILE: passwordFile },
    encoding: 'utf8',
  });
}

const env = {
  ...process.env,
  TAURI_SIGNING_PRIVATE_KEY: key,
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password(),
};
const tauri = join('node_modules', '@tauri-apps', 'cli', 'tauri.js');

function runTauriBuild(lean, noBundle = false) {
  const args = [tauri, 'build'];
  if (noBundle) {
    args.push('--no-bundle');
  } else {
    args.push('--bundles', mac ? (lean ? 'app' : 'app,dmg') : 'nsis');
  }
  args.push('--config', 'src-tauri/tauri.updater.conf.json');
  if (lean) args.push('--config', 'src-tauri/tauri.lean.conf.json');
  args.push('--', '--locked');
  console.log(
    `\nBuilding Capsio (${lean ? 'lean updater' : noBundle ? 'release binary' : 'full installer'})...`,
  );
  const build = spawnSync(process.execPath, args, { stdio: 'inherit', env });
  if (build.status !== 0) process.exit(build.status ?? 1);
  if (!noBundle) {
    const stageArgs = ['scripts/stage-release.mjs'];
    if (lean) stageArgs.push('--lean');
    const stage = spawnSync(process.execPath, stageArgs, { stdio: 'inherit' });
    if (stage.status !== 0) process.exit(stage.status ?? 1);
  }
}

function runCustomWindowsInstaller() {
  console.log('\nPackaging Capsio Obsidian Pro custom Windows installer...');
  const pack = spawnSync(process.execPath, ['scripts/package-custom-installer.mjs'], {
    stdio: 'inherit',
  });
  if (pack.status !== 0) process.exit(pack.status ?? 1);
}

if (buildBoth) {
  if (!mac && !forceNsis) {
    // Lean NSIS updater (~20 MB signed) builds target/release/capsio.exe first, then our
    // custom Obsidian Pro Zstd SFX wraps the full offline setup in seconds.
    runTauriBuild(true);
    runCustomWindowsInstaller();
  } else {
    runTauriBuild(false);
    runTauriBuild(true);
  }
} else if (leanOnly) {
  runTauriBuild(true);
} else if (!mac && !forceNsis) {
  runTauriBuild(false, true);
  runCustomWindowsInstaller();
} else {
  runTauriBuild(false);
}
