import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'vendor/yita');
const output = join(root, 'src-tauri/release-resources/quick-translate');
const legacyOutput = join(root, 'src-tauri/release-resources/yita');
const licensesOutput = join(root, 'src-tauri/release-resources/licenses/quick-translate');
const rid =
  process.platform === 'win32'
    ? 'win-x64'
    : process.platform === 'darwin'
      ? `osx-${process.arch}`
      : null;
if (!rid) throw new Error('Quick translation currently supports Windows and macOS.');
const dotnet = (() => {
  if (process.env.CAPSIO_DOTNET) return process.env.CAPSIO_DOTNET;
  const bin = process.platform === 'win32' ? 'dotnet.exe' : 'dotnet';
  for (const candidate of [
    process.env.DOTNET_ROOT ? join(process.env.DOTNET_ROOT, bin) : null,
    join(root, 'tools', 'dotnet', bin),
  ]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return 'dotnet';
})();
// macOS ties privacy grants (Accessibility, Input Monitoring) and Keychain access to the
// signature. With APPLE_SIGNING_IDENTITY set, the helper and the component are signed
// with it, so grants survive updates; a different identity builds them again.
const identity = process.platform === 'darwin' ? (process.env.APPLE_SIGNING_IDENTITY ?? '') : '';
const fingerprint = createHash('sha256')
  .update('quick-translate-v2-singlefile')
  .update(rid)
  .update(identity)
  .update(readFileSync(fileURLToPath(import.meta.url)));

function hashDirectory(path) {
  for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (['bin', 'obj', 'TestResults'].includes(entry.name)) continue;
    const child = join(path, entry.name);
    if (entry.isDirectory()) hashDirectory(child);
    else fingerprint.update(child.slice(source.length)).update(readFileSync(child));
  }
}
hashDirectory(source);
for (const asset of [
  'public/brand/capsio-light.png',
  'public/brand/capsio-dark.png',
  'src-tauri/icons/icon.ico',
])
  fingerprint.update(asset).update(readFileSync(join(root, asset)));
const hash = fingerprint.digest('hex');
const stamp = join(output, 'capsio-source.sha256');
const exeName = process.platform === 'win32' ? 'capsio-translate.exe' : 'capsio-translate';
const exe = join(output, exeName);
const uiaExe = join(output, 'capsio-translate-uia.exe');

function run(command, args, extraEnv = {}) {
  const result = spawnSync(command, args, {
    cwd: source,
    stdio: 'inherit',
    windowsHide: true,
    env: { ...process.env, ...extraEnv },
  });
  if (result.error || result.status !== 0)
    throw new Error(`${command} failed: ${result.error?.message ?? result.status}`);
}

function findDepsJson(project, tfm, dependencyFile, stageDir) {
  const candidates = [
    join(stageDir, dependencyFile),
    join(source, 'src', project, 'obj', 'Release', tfm, rid, dependencyFile),
    join(source, 'src', project, 'bin', 'Release', tfm, rid, dependencyFile),
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found)
    throw new Error(`Missing ${dependencyFile} for ${project} (${candidates.join(', ')})`);
  return found;
}

function collectLicenses(project, tfm, dependencyFile, stageDir, destination) {
  const assets = JSON.parse(
    readFileSync(join(source, 'src', project, 'obj/project.assets.json'), 'utf8'),
  );
  const dependencies = JSON.parse(
    readFileSync(findDepsJson(project, tfm, dependencyFile, stageDir), 'utf8'),
  );
  const packages = new Map(
    Object.entries(assets.libraries)
      .filter(([, value]) => value.type === 'package')
      .map(([name, value]) => [name, value.path]),
  );
  for (const name of Object.keys(dependencies.libraries)) {
    if (name.startsWith('runtimepack.'))
      packages.set(name, name.slice('runtimepack.'.length).toLowerCase());
  }
  const inventory = [];
  function notices(path, relative = '') {
    return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
      const file = join(relative, entry.name);
      return entry.isDirectory()
        ? notices(join(path, entry.name), file)
        : /^(license|licence|copying|notice|third.party.notices)([.-]|$)/i.test(entry.name) ||
            entry.name.endsWith('.nuspec')
          ? [file]
          : [];
    });
  }
  for (const [name, path] of packages) {
    const directory = Object.keys(assets.packageFolders)
      .map((folder) => join(folder, path))
      .find(existsSync);
    if (!directory) throw new Error(`Missing restored package: ${name}`);
    const files = notices(directory);
    const target = join(destination, 'Packages', name);
    mkdirSync(target, { recursive: true });
    for (const file of files) {
      mkdirSync(dirname(join(target, file)), { recursive: true });
      cpSync(join(directory, file), join(target, file));
    }
    if (files.every((file) => file.endsWith('.nuspec'))) {
      const fallback = name.startsWith('Avalonia')
        ? 'Avalonia-MIT.txt'
        : name.startsWith('MicroCom.Runtime/')
          ? 'MicroCom-MIT.txt'
          : name.startsWith('Tmds.DBus.Protocol/')
            ? 'Tmds-DBus-MIT.txt'
            : name.startsWith('Markdig/')
              ? 'Markdig-BSD-2-Clause.txt'
              : null;
      if (!fallback) throw new Error(`Missing license text: ${name}`);
      cpSync(join(source, 'LICENSES', fallback), join(target, fallback));
      files.push(fallback);
    }
    inventory.push({ package: name, notices: files });
  }
  writeFileSync(join(destination, 'dependency-inventory.json'), JSON.stringify(inventory, null, 2));
}

const upToDate =
  existsSync(exe) &&
  existsSync(stamp) &&
  readFileSync(stamp, 'utf8') === hash &&
  existsSync(join(licensesOutput, 'dependency-inventory.json')) &&
  (process.platform !== 'win32' || existsSync(uiaExe));

if (!upToDate) {
  const stageRoot = join(source, 'obj', 'capsio-stage', rid);
  const stageDesktop = join(stageRoot, 'desktop');
  const stageUia = join(stageRoot, 'uia');
  rmSync(stageRoot, { recursive: true, force: true });
  mkdirSync(stageDesktop, { recursive: true });

  const publish = (project, stageDir, includeNativeSelfExtract) =>
    run(dotnet, [
      'publish',
      `src/${project}/${project}.csproj`,
      '-c',
      'Release',
      '-r',
      rid,
      '--self-contained',
      'true',
      '-p:PublishSingleFile=true',
      `-p:IncludeNativeLibrariesForSelfExtract=${includeNativeSelfExtract ? 'true' : 'false'}`,
      '-p:EnableCompressionInSingleFile=true',
      '-p:SatelliteResourceLanguages=en',
      '-p:DebugType=none',
      '-p:DebugSymbols=false',
      '-o',
      stageDir,
      '--nologo',
    ]);

  // Windows bundles native DLLs inside the single-file executable; macOS keeps native .dylibs
  // beside the Mach-O binary so codesign --deep signs every library cleanly without ~/.net extraction.
  publish('Yita.Desktop', stageDesktop, process.platform === 'win32');
  if (process.platform === 'win32') {
    mkdirSync(stageUia, { recursive: true });
    publish('Yita.Native.Windows.UIA.Worker', stageUia, true);
  }

  rmSync(output, { recursive: true, force: true });
  mkdirSync(output, { recursive: true });

  const builtDesktop = join(
    stageDesktop,
    process.platform === 'win32' ? 'Yita.Desktop.exe' : 'Yita.Desktop',
  );
  if (!existsSync(builtDesktop)) throw new Error(`Missing published binary: ${builtDesktop}`);
  cpSync(builtDesktop, exe);

  // Copy any unbundled native libraries (.dll on Windows if any remained, .dylib on macOS).
  const nativeExt = process.platform === 'win32' ? '.dll' : '.dylib';
  for (const dir of process.platform === 'win32' ? [stageDesktop, stageUia] : [stageDesktop]) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith(nativeExt)) {
        cpSync(join(dir, entry.name), join(output, entry.name));
      }
    }
  }

  if (process.platform === 'win32') {
    const builtUia = join(stageUia, 'Yita.UIA.Worker.exe');
    if (!existsSync(builtUia)) throw new Error(`Missing published UIA worker: ${builtUia}`);
    cpSync(builtUia, uiaExe);
  } else {
    run('bash', ['scripts/Build-Mac-Helper.sh', output], { CAPSIO_HELPER_BRAND: 'capsio' });
    const signId = identity || '-';
    for (const entry of readdirSync(output, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.dylib')) {
        run('codesign', ['--force', '--sign', signId, join(output, entry.name)]);
      }
    }
    run('codesign', ['--force', '--sign', signId, exe]);
  }

  // Keep upstream MIT & NuGet notices cleanly separated under release-resources/licenses/quick-translate/
  // rather than cluttering the runtime engine folder.
  rmSync(licensesOutput, { recursive: true, force: true });
  mkdirSync(licensesOutput, { recursive: true });
  cpSync(join(source, 'LICENSE'), join(licensesOutput, 'Yita-LICENSE.txt'));
  cpSync(join(source, 'UPSTREAM.json'), join(licensesOutput, 'Yita-UPSTREAM.json'));
  cpSync(join(source, 'NOTICE.md'), join(licensesOutput, 'Yita-NOTICE.md'));
  cpSync(join(source, 'LICENSES'), join(licensesOutput, 'ThirdParty'), { recursive: true });
  cpSync(
    join(source, 'src/Yita.App/Assets/Fonts/LICENSE-SourceSans.md'),
    join(licensesOutput, 'LICENSE-SourceSans.md'),
  );
  collectLicenses('Yita.Desktop', 'net8.0', 'Yita.Desktop.deps.json', stageDesktop, licensesOutput);
  if (process.platform === 'win32') {
    collectLicenses(
      'Yita.Native.Windows.UIA.Worker',
      'net8.0-windows',
      'Yita.UIA.Worker.deps.json',
      stageUia,
      join(licensesOutput, 'WindowsUIA'),
    );
  }
  writeFileSync(stamp, hash);
  rmSync(stageRoot, { recursive: true, force: true });
}

if (existsSync(legacyOutput)) {
  rmSync(legacyOutput, { recursive: true, force: true });
}

// `tauri build --no-bundle` is also a supported local acceptance distribution.
const cargoTarget = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target');
for (const mode of ['debug', 'release']) {
  const legacyDest = join(cargoTarget, mode, 'yita');
  if (existsSync(legacyDest)) rmSync(legacyDest, { recursive: true, force: true });
  const destination = join(cargoTarget, mode, 'engines', 'quick-translate');
  const destinationStamp = join(destination, 'capsio-source.sha256');
  if (!existsSync(destinationStamp) || readFileSync(destinationStamp, 'utf8') !== hash) {
    rmSync(destination, { recursive: true, force: true });
    cpSync(output, destination, { recursive: true });
  }
}
console.log(
  `Quick-translate engine ready (${rid}); single-file .NET runtime bundled cleanly in release-resources/quick-translate.`,
);
