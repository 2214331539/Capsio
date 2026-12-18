"""Native checks run only on disposable GitHub macOS runners."""
import argparse
import hashlib
import json
import os
import pathlib
import plistlib
import subprocess
import sys
import time
import traceback

parser = argparse.ArgumentParser()
parser.add_argument('--native')
parser.add_argument('--bundle')
args = parser.parse_args()
if os.environ.get('GITHUB_ACTIONS') != 'true' or os.uname().machine != 'arm64':
    raise SystemExit('This check requires a disposable GitHub Apple Silicon runner.')
root = pathlib.Path('.test-artifacts/macos').resolve()
root.mkdir(parents=True, exist_ok=True)

def run(*argv, **kwargs):
    return subprocess.run(argv, check=True, text=True, timeout=120, **kwargs)

def annotate(title, text):
    # Job logs need admin rights; annotations are visible on the run page to everyone.
    body = text[-4000:].replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A')
    print(f'::error title={title}::{body}', flush=True)

def report_failure(kind, value, trace):
    annotate('macOS verification', ''.join(traceback.format_exception(kind, value, trace)))
    sys.__excepthook__(kind, value, trace)

sys.excepthook = report_failure

if args.native:
    report = root / 'native-report.json'
    env = dict(os.environ, CAPSIO_NATIVE_SMOKE='1',
               CAPSIO_DATA_DIR=str(root / 'native/workspace'),
               CAPSIO_NATIVE_REPORT=str(report))
    try:
        with (root / 'native.log').open('w') as log:
            subprocess.run([str(pathlib.Path(args.native).resolve())], env=env,
                           stdout=log, stderr=subprocess.STDOUT, check=True, timeout=180)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        output = (root / 'native.log').read_text(errors='replace')
        print(output[-20000:])
        details = report.read_text() if report.exists() else '(no report)'
        print(details)
        annotate('native smoke', f'{error}\n{details}\n--- log tail ---\n{output[-2500:]}')
        raise
    result = json.loads(report.read_text())
    if not result['passed']:
        annotate('native smoke report', json.dumps(result, ensure_ascii=False, indent=1))
        raise SystemExit(result)
    print(json.dumps(result, ensure_ascii=False))

if args.bundle:
    bundle = pathlib.Path(args.bundle).resolve()
    disks = list((bundle / 'dmg').glob('*.dmg'))
    if len(disks) != 1:
        raise SystemExit('Expected exactly one DMG')
    mount = root / 'mounted'
    mount.mkdir(exist_ok=True)
    installed = root / 'Applications'
    installed.mkdir(exist_ok=True)
    app = installed / 'Capsio.app'
    run('hdiutil', 'verify', str(disks[0]))
    # Tauri embeds this repository's Apache-2.0 license in the DMG. hdiutil
    # requires acceptance on stdin even in a non-interactive CI session.
    run('hdiutil', 'attach', str(disks[0]), '-nobrowse', '-readonly', '-mountpoint', str(mount),
        input='Y\n')
    try:
        run('ditto', str(mount / 'Capsio.app'), str(app))
    finally:
        run('hdiutil', 'detach', str(mount))
    metadata = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
    if metadata['LSMinimumSystemVersion'] != '14.0':
        raise SystemExit('Unexpected minimum macOS version')
    binary = app / 'Contents/MacOS' / metadata['CFBundleExecutable']
    # Codex ships as upstream's whole package in the resources (agent/process.rs engine_path).
    engine = app / 'Contents/Resources/engines/codex/bin/codex'
    latex = app / 'Contents/MacOS/tectonic'
    translator = app / 'Contents/Resources/engines/pdf-translate/python/bin/python3.11'
    quick_translate = app / 'Contents/Resources/engines/quick-translate/capsio-translate'
    for executable in [binary, engine, latex, quick_translate]:
        arch = run('lipo', '-archs', str(executable), capture_output=True).stdout.strip()
        if arch != 'arm64':
            raise SystemExit(f'Wrong architecture in {executable}: {arch}')
        run('codesign', '--verify', '--strict', '--verbose=2', str(executable))
    run('codesign', '--verify', '--deep', '--strict', '--verbose=2', str(app))
    run(str(engine), '--version')
    run(str(latex), '--version')
    run(str(translator), '-I', '-B', '-c', 'import babeldoc')
    if os.environ.get('MACOS_SIGNING') == 'developer-id':
        run('xcrun', 'stapler', 'validate', str(app))
        run('spctl', '--assess', '--type', 'execute', '--verbose=2', str(app))
    # These paths belong to the throwaway runner, never a developer's Mac.
    run(str(binary), '--capsio-migrate-storage')
    data = pathlib.Path.home() / 'Library/Application Support/Capsio'
    manifest = json.loads((data / 'capsio-storage.json').read_text())
    container = pathlib.Path(manifest['directory'])
    if not container.is_relative_to(data):
        raise SystemExit('Application data must be outside the signed app')
    sentinel = container / 'release-verification.txt'
    sentinel.write_text('preserve existing research data', encoding='utf8')
    run('ditto', str(bundle / 'macos/Capsio.app'), str(app))
    run(str(binary), '--capsio-migrate-storage')
    if sentinel.read_text() != 'preserve existing research data':
        raise SystemExit('Reinstall changed existing application data')
    # LaunchServices exercises a Finder-style launch with the GUI environment.
    run('open', '-n', str(app))
    time.sleep(8)
    process = run('pgrep', '-f', str(binary), capture_output=True).stdout.strip()
    if not process:
        raise SystemExit('Packaged application did not remain running')
    run('osascript', '-e', 'tell application id "com.capsio.desktop" to quit')
    run('codesign', '--verify', '--deep', '--strict', str(app))
    result = {'passed': True, 'arch': 'arm64', 'minimumSystemVersion': '14.0',
              'signing': os.environ.get('MACOS_SIGNING', 'adhoc'),
              'checks': ['DMG mount', 'app and Agent architecture/signature', 'Agent execution',
                         'external data location', 'reinstall preserves data', 'LaunchServices startup'],
              'dmgSha256': hashlib.sha256(disks[0].read_bytes()).hexdigest()}
    (root / 'package-report.json').write_text(json.dumps(result, indent=2))
    print(json.dumps(result))
