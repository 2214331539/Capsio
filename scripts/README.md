# Scripts

Node scripts unless the name says otherwise. Run them from the repository root.

## Preparing assets

`pnpm dev` and `pnpm build` run the first three themselves; `pnpm test:ui` runs the first two.

| Script | What it does |
| --- | --- |
| `prepare-icons.mjs` | Puts the largest frame of the app icon first, which Tauri uses for the window icon |
| `prepare-pdf.mjs` | Copies pdf.js fonts, character maps and WebAssembly to `public/pdfjs/` |
| `prepare-agent.mjs` | Downloads and verifies the Codex release the built-in agent runs (`pnpm prepare:agent`) |
| `prepare-tectonic.mjs` | Downloads and verifies the bundled Tectonic LaTeX engine (`pnpm prepare:tectonic`); versions in `tectonic-assets.json`, warm-up documents in `tectonic-warmup/` |
| `prepare-uv.mjs` | Fetches uv, which builds the full-text translation engine; versions in `uv-assets.json` |
| `prepare-babeldoc.mjs` | Builds the full-text translation engine (BabelDOC through pdf2zh-next) for the installer (`pnpm prepare:babeldoc`) |
| `prepare-translation.mjs` | Builds the quick translation helper (Yita) for the installer (`pnpm prepare:translation`) |
| `prepare-licenses.mjs` | Collects third-party licences into the installer's resources |
| `download.mjs` | Downloads through the system proxy, for the scripts above |
| `platform.mjs` | Maps a Rust target to its platform, architecture and file names |

## Development data

| Script | What it does |
| --- | --- |
| `dev-data.mjs` | Shows where development and release data live, and refreshes the development copy (`CapsioDevData`, next to the source folder) from the release data (`pnpm dev:data`) |

## Checks

| Script | What it does |
| --- | --- |
| `check-secrets.mjs` | Refuses keys, passwords, real phone numbers and server login details in what goes to the public repository (`pnpm check:secrets`; the pre-push hook in `.githooks/` runs it). Known test values are listed in `check-secrets.allow` |
| `verify-ui.mjs` | Starts a Vite server and runs the browser suites below (`pnpm test:ui [suite]`); stops only the server it started |
| `verify-{collaboration,experiments,git,reader,assistant,notes}-ui.mjs` | One browser suite each, against fixtures; reports and screenshots go to `.test-artifacts/` |
| `ui-test-browser.mjs` | Opens Edge on Windows or Playwright's Chromium elsewhere, for the suites |
| `verify-agent-harness.mjs` | Runs the bundled Codex against a local fake model endpoint, with isolated data |
| `verify-experiment-runner.mjs` | Checks the Windows release build runs experiments |
| `verify-translation-service.mjs` | Drives the packaged quick translation helper through its real pipes |
| `verify-installer.ps1`, `verify-macos.py` | Installer and native checks that run only on disposable CI runners |
| `fixtures/` | Fake services the checks above talk to |

`*.test.mjs` files test the scripts themselves: `node --test scripts/*.test.mjs`.

## Release

| Script | What it does |
| --- | --- |
| `check-release.mjs` | Checks a version tag matches the version in the app's manifests |
| `build-release.mjs` | Builds this computer's installer and update package (`--lean` builds a ~20 MB updater package without heavy runtimes; `--both` builds full offline installer + lean updater) |
| `stage-release.mjs` | Puts the update package, its signature and the installer in `.release/` (`--lean` stages `*_update.exe` / `*_update.app.tar.gz`) |
| `package-runtimes.mjs` | Packages heavy runtimes (`codex`, `babeldoc`, `yita`, `tectonic-cache`) into `.release/runtimes/<target>/*.tar.gz` with SHA-256 (`pnpm runtimes:package`) |
| `publish-runtimes.mjs` | Uploads only changed runtime archives and merges `capsio/runtimes/manifest.json` on `capsio-download` OSS (`pnpm runtimes:publish`) |
| `publish-installer.mjs` | Uploads the staged installer and update manifest to `capsio-download` OSS (prefers lean `*_update.*` for `latest.json`, and mirrors manifests to legacy bucket when `LEGACY_OSS_ACCESS_KEY_ID`/`SECRET` are set) |
| `setup-macos-signing.sh` | Sets up Developer ID signing on a macOS runner, or ad-hoc signing without it |

How a release goes from tag to download is in [docs/开发流程](../docs/开发流程/).
