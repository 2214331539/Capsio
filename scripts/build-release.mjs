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

function runBuild(lean) {
  const args = [
    tauri,
    'build',
    '--bundles',
    mac ? (lean ? 'app' : 'app,dmg') : 'nsis',
    '--config',
    'src-tauri/tauri.updater.conf.json',
  ];
  if (lean) args.push('--config', 'src-tauri/tauri.lean.conf.json');
  args.push('--', '--locked');
  console.log(`\nBuilding Capsio (${lean ? 'lean updater' : 'full installer'})...`);
  const build = spawnSync(process.execPath, args, { stdio: 'inherit', env });
  if (build.status !== 0) process.exit(build.status ?? 1);
  const stageArgs = ['scripts/stage-release.mjs'];
  if (lean) stageArgs.push('--lean');
  const stage = spawnSync(process.execPath, stageArgs, { stdio: 'inherit' });
  if (stage.status !== 0) process.exit(stage.status ?? 1);
}

if (buildBoth) {
  runBuild(false);
  runBuild(true);
} else {
  runBuild(leanOnly);
}
