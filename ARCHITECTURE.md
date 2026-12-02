# Architecture

Capsio is a local-first desktop research workspace built with [Tauri 2](https://tauri.app): a React and TypeScript interface (`src/`) on top of a Rust host core (`src-tauri/`). Pure domain and storage rules that need no Tauri runtime live in a standalone Rust crate (`crates/capsio-core/`), and accounts, project sync, billing, and the official model gateway run on a modular Node.js server (`server/`).

This document describes the code layout, layer boundaries, third-party integration seams, and verification gates. Product behaviour lives in [docs/产品设计](docs/产品设计/README.md); contribution workflow and environment setup live in [CONTRIBUTING.md](CONTRIBUTING.md).

## Repository Layout

| Path | Responsibility |
| --- | --- |
| `src/` | React 19 + TypeScript UI, strictly layered and lint-enforced |
| `src-tauri/src/` | Tauri 2 desktop host, IPC commands, OS/process primitives, and native adapters |
| `crates/capsio-core/` | Pure Rust core: atomic workspace storage, schema validation, path safety, local literature library, reference parsers |
| `server/` | Node.js cloud control plane: auth, cloud projects/sync, OSS blobs, OpenAlex proxy, billing, model gateway, admin portal |
| `vendor/yita/` | Vendored Avalonia/.NET selection-translation companion app (see Third-Party Boundaries below) |
| `scripts/` | Sidecar & asset preparation, release packaging, secret scanning, and Playwright UI suites ([scripts/README.md](scripts/README.md)) |
| `docs/` | Product design, UI/UX standards, technical architecture plans, and refactor logs (mostly in Chinese) |

## Frontend (`src/`)

### Enforced Layer Hierarchy

Each top-level folder in `src/` is a layer that may only import from layers strictly below it. `pnpm lint` (`import-x/no-restricted-paths` in [eslint.config.js](eslint.config.js)) fails on upward imports, deep cross-feature TypeScript imports, and any cross-feature `.css` import. Tests (`*.test.ts(x)` and `src/test/`) are free to compose layers.

| Layer | Folders | Responsibility |
| --- | --- | --- |
| Composition | `app/` | Root window wiring (`App.tsx`, `AppContent.tsx`, `AppDialogs.tsx`), lifecycle hooks, keyboard shortcuts, session layout |
| Shell | `shell/` | Window chrome: title bar, sidebar, right auxiliary dock, toast/notification surfaces, web preview |
| Features | `features/<area>/` | 17 self-contained feature slices (`account`, `assistant`, `docs`, `experiments`, `files`, `literature`, `models`, `notes`, `onboarding`, `projects`, `recommendations`, `remote`, `search`, `settings`, `translation`, `update`, `writing`). Cross-feature imports must go through a feature's public `index.ts` barrel and remain acyclic. |
| Reader | `reader/` | PDF.js renderer, text layer, outline, highlights/annotations, SyncTeX/reading-position sync |
| Shared UI & Editors | `components/`, `editor/` | Feature-agnostic UI primitives, workspace chrome (`DocumentTabs`, `TreeView`, `CodeSearch`, `TerminalPanel`), Markdown/KaTeX rendering, CodeMirror 6 & live Markdown editors |
| State | `stores/` | Shared Zustand stores (`workspace`, `cloud`, `code-context`, `data-location`, `development`, `executions`, `manuscripts`, `notes`, `profile`, `recommendations`, `upgrade`) |
| Platform | `platform/` | Sole boundary to `@tauri-apps/*` and `localStorage` (`platform/storage.ts`, `platform/native.ts`, typed IPC wrappers, page event bus) |
| Base | `domain/`, `i18n/` | Pure domain types, validation/account/experiment helpers, storage key registry, Chinese/English message catalog |

### Platform & State Contracts

- **Tauri boundary**: Only `src/platform/` may import `@tauri-apps/*` (enforced by `no-restricted-imports`). Every desktop capability exposes typed functions in `platform/<area>.ts`.
- **Browser storage boundary**: Direct `localStorage` access is blocked outside `src/platform/storage.ts` and `src/i18n/preferences.ts` (enforced by ESLint `no-restricted-globals` / `no-restricted-properties`). All key names are registered in `src/domain/storage-keys.ts`.
- **Workspace store**: `stores/workspace.ts` owns the loaded workspace state; `App` provides it through `WorkspaceStoreProvider` and components read via `useWorkspaceStore()`.
- **Page event bus**: Cross-pane actions (`platform/events.ts`) use typed `AppEvents` via `emit` / `on` so sibling panels communicate without direct component references.
- **Design tokens & styles**: All palettes (`graphite`, `paper`, `dark`), typography, radii, and bar heights live in `src/styles/tokens.css`; motion timings are installed from `src/platform/motion.ts`. Stylesheets sit beside their components and never import across features.

## Rust Core (`src-tauri/src/` & `crates/capsio-core/`)

### Command Registration & Security

Every `#[tauri::command]` handler is registered in three places, verified automatically by `testing::command_registry`:

1. `tauri::generate_handler![...]` in `src-tauri/src/lib.rs`;
2. the command allow-list in `src-tauri/build.rs` (which generates `permissions/autogenerated/`);
3. `allow-<command-name>` entries in `src-tauri/capabilities/main.json` (and `workspace-window.json` where required).

Trusted desktop commands validate the caller webview via `ipc::trusted(&view)?` and offload disk, process, or network work through `ipc::blocking(...)`. Production Rust code maintains zero `.unwrap()` calls and passes `cargo clippy --workspace --all-targets --locked -- -D warnings`.

### Structured Errors (`src-tauri/src/error.rs`)

Commands return `Result<T, String>` with user-facing Chinese messages. Internally, operations whose callers branch on failure semantics return `AppError` (`ErrorKind::{Transient, Refused, NotFound, Failed}`), e.g., AI requests (`ai/`), collaboration auth/token refresh (`collaboration/client.rs`), and OpenAlex scholarly fetches (`literature/scholar.rs`). `From<AppError> for String` converts seamlessly at IPC boundaries.

### `src-tauri/src/` Module Tree

| Module | Responsibility |
| --- | --- |
| `platform/` | Host OS primitives: `credentials.rs`, `data_location.rs`, `local_process.rs`, `network.rs` (proxy), `tray.rs`, `unix_process.rs` (`#[cfg(unix)]`), `updates.rs`, `webview_profile.rs` |
| `agent/` | Embedded Codex agent engine: `mod.rs` (session/state), `commands.rs` (IPC), `process.rs`, `protocol.rs`, `config.rs`, `tools.rs`, `execution.rs`, `materials.rs`, `papers.rs`, `docs.rs`, `notes.rs`, `skills.rs`, `web.rs`, `account.rs`, `attachments.rs`, `scratch.rs`, `registry.rs`, `place.rs`, `quiet_process.rs` |
| `ai/` | Model providers, connection verification, and SSE streaming (`mod.rs`, `connections.rs`, `format.rs`, `stream.rs`, `verification.rs`) |
| `browser/` | Isolated native WebView browser tabs (`mod.rs`, `agent.rs`, `macos.rs`, `windows.rs`) |
| `collaboration/` | Cloud auth/HTTP client (`client.rs`), account/billing commands (`mod.rs`), project/sync commands (`projects.rs`), role guards (`permissions.rs`), and multi-device sync engine (`sync/{mod,state,remote,plan,scan,records,files,resolution,tests}.rs`) |
| `documents/` | Manuscripts & LaTeX compilation (`writing.rs`, `writing/`), block documents (`docs.rs`), notes (`notes.rs`), attachments (`attachments.rs`), archives (`archive.rs`) |
| `experiments/` | Managed local runs (`mod.rs`, `runner.rs`, `catalog.rs`, `trust.rs`), Python environments (`python.rs`), PTY terminals (`terminal.rs`) |
| `literature/` | Local literature state/watchers (`library.rs`), Zotero/BibTeX/RIS import (`library_import.rs`), PDF outline (`reader.rs`), OpenAlex/arXiv search (`scholar.rs`), web clipping (`weblink.rs`) |
| `radar/` | Paper recommendation feeds, profile scoring, screening, storage, and background worker (`mod.rs`, `commands.rs`, `worker.rs`, `store.rs`, `brief.rs`, `feeds.rs`, `profile.rs`, `screen.rs`) |
| `translation/` | Full-text BabelDOC paper translator (`translator/{mod,commands,run,claims,pause}.rs` + `translator_run.py`), translation window (`translation_window.rs`), Yita quick-translation bridge (`yita.rs`) |
| `testing/` | Test-only and debug-only harnesses: `command_registry.rs`, `ipc_smoke.rs`, `path_cases.rs`, `literature_smoke.rs` |
| Root files | `lib.rs`, `main.rs`, `error.rs`, `ipc.rs`, `code.rs` (directory leases), `git.rs`, `remote.rs` (SSH/SFTP), `research.rs` (project files & Git commands) |

### `crates/capsio-core/src/`

Window-independent Rust rules tested directly without Tauri:

- `storage.rs` — Atomic workspace JSON persistence with byte-verified parse caching, revision checks, and backup/restore
- `storage_location.rs` — Portable data-directory relocation and legacy `ScientifyData` adoption
- `workspace.rs` — Schema validation and backwards-compatible normalization
- `paths.rs` — Cross-platform portable relative-path and filename rules
- `research.rs` — Project file root isolation, symlink rejection, and bounded reads/writes
- `library/` — Local literature directory engine split into `mod.rs` (index/scan/binding), `ops.rs` (mutations/notes/imports/bibliography), and `records.rs` (paper metadata/highlights/translation candidates)
- `references/` — BibTeX, RIS, and Zotero importers/parsers

## Cloud Server (`server/src/`)

A zero-framework Node.js ESM HTTP service backed by PostgreSQL and Alibaba Cloud OSS:

| Module | Responsibility |
| --- | --- |
| `server.mjs` | HTTP bootstrap, CORS, `/v1/health`, `/v1/client-policy`, `/v1/errors`, top-level error formatting, and route dispatch |
| `rate-limit.mjs` | Shared bounded sliding-window rate limiter (`createRateLimiter`) used across all 8 throttled server endpoints |
| `routes/` | `auth.mjs` (SMS/password auth, refresh rotation, profile), `projects.mjs` (projects, members, entity pull/push), `blobs.mjs` (OSS presign, size-verified commit, download, delete) |
| `billing/` | Official model gateway & proxy (`proxy.mjs`, `ssrf.mjs`), metering (`meter.mjs`, `pricing.mjs`), ledger & plans (`ledger.mjs`, `plans.mjs`, `account.mjs`), per-user RPM/concurrency (`limits.mjs`), catalog (`models.mjs`), and desktop billing routes (`routes.mjs`) |
| `admin/` | Same-origin `/admin` SPA + audited API split into `routes.mjs` (static/session/audit/errors), `user-routes.mjs` (users/teams/plans/codes/orders), `model-routes.mjs` (channels/models/discovery/import), `helpers.mjs`, `queries.mjs`, and `session.mjs` |
| Core modules | `auth.mjs`, `client-policy.mjs`, `config.mjs`, `db.mjs`, `errors.mjs`, `http.mjs`, `jobs.mjs`, `jwt.mjs`, `migrations.mjs`, `openalex.mjs`, `oss.mjs`, `signin.mjs`, `sms.mjs`, `sync.mjs` |

## Embedded & Third-Party Open-Source Boundaries

Capsio integrates several open-source components behind isolated adapters so upstream upgrades never leak across application code:

| Component | Location / Packaging | Integration Seam |
| --- | --- | --- |
| **Yita** (selection translation) | `vendor/yita/` (built via `scripts/prepare-translation.mjs`) | `src-tauri/src/translation/yita.rs` (JSON-RPC bridge) + `src-tauri/src/platform/tray.rs` |
| **Codex app-server** (AI agent) | Bundled sidecar (`scripts/prepare-agent.mjs`) | `src-tauri/src/agent/{process,protocol,config,tools}.rs` + `src/platform/agent.ts` |
| **BabelDOC / pdf2zh-next** (full-text PDF translation) | Bundled Python runtime (`scripts/prepare-babeldoc.mjs`) | `src-tauri/src/translation/translator/{mod,run}.rs` + `translator_run.py` |
| **Tectonic** (LaTeX compilation) | Bundled binary (`scripts/prepare-tectonic.mjs`) | `src-tauri/src/documents/writing/` |
| **PDF.js** (`pdfjs-dist`) | Bundled offline worker (`scripts/prepare-pdf.mjs`) | `src/reader/` |
| **Tiptap / ProseMirror** (block documents) | npm packages | `src/features/docs/editor/` |
| **CodeMirror 6** (code, LaTeX, Markdown) | npm packages | `src/editor/` |
| **xterm.js** (interactive terminal) | npm packages (lazy-loaded) | `src/components/workspace/TerminalPanel.tsx` |

## Legacy Compatibility Anchors (`scientify`)

Capsio was originally named **Scientify**. The following persisted identifiers are **intentionally immutable** so existing installations, user libraries, and sessions upgrade losslessly:

| Anchor | Where | Why it must stay |
| --- | --- | --- |
| `.scientify/` folder in user libraries | `crates/capsio-core/src/library/`, `src-tauri/src/translation/translator/`, `src-tauri/src/collaboration/sync/` | Holds `library.json`, `papers/<sha256>.json`, `translations/<sha256>.pdf`, and sync records on user disks |
| `ScientifyData/`, `scientify-storage.json`, `.scientify-storage.lock`, `com.scientify.desktop`, Windows `Uninstall\Scientify` | `crates/capsio-core/src/storage_location.rs`, `src-tauri/src/platform/data_location.rs`, `src/features/update/renamed-app.ts` | Adopts and cleans up data/installations from pre-rename releases |
| `scientify.*` `localStorage` migration | `src/platform/renamed-storage.ts`, `src/domain/storage-keys.ts` | One-time migration of UI preferences and reading positions to `capsio.*` |
| `scientify://docs/...` links & `scientify_*` tool names | `src/platform/doc-links.ts`, `src/features/docs/editor/extensions.ts`, `src/features/assistant/agent-session.ts` | Keeps saved document cross-links and old conversation histories clickable/readable |
| Legacy workspace IDs `"scientify"` / `"scientify-collaboration"` | `crates/capsio-core/src/workspace.rs` | Normalizes older workspace files onto official Capsio IDs on load |
| Server header/JWT/HKDF & updater manifest aliases | `server/src/client-policy.mjs` (`x-scientify-version`), `server/src/jwt.mjs` (`scientify-collaboration`), `server/src/billing/models.mjs` (HKDF salt `'scientify'`), `scripts/publish-installer.mjs` | Preserves encrypted channel keys, existing JWTs, and auto-update paths for pre-rename clients |

## Verification Gates

| Check | Command | Scope |
| --- | --- | --- |
| Formatting | `pnpm format:check` | Prettier over `src/`, `scripts/*.mjs`, `server/src/`, `server/tests/` |
| TypeScript | `pnpm check` | `tsc --noEmit` (strict mode) |
| Lint & Boundaries | `pnpm lint` | ESLint (`--max-warnings=0`): 8-layer boundaries, feature barrels, no cross-feature CSS, Tauri & `localStorage` boundaries, React hooks, server ESM rules |
| Frontend Unit Tests | `pnpm test --maxWorkers=2` | Vitest + Testing Library (jsdom) |
| Playwright UI Suites | `pnpm test:ui [suite]` | Live Vite browser verification across `collaboration`, `experiments`, `git`, `reader`, `assistant`, `notes` |
| Rust Format & Lint | `cargo fmt --all -- --check` & `cargo clippy --workspace --all-targets --locked -- -D warnings` | Zero-warning lint across `capsio-core` and `src-tauri` |
| Rust Tests | `cargo test --workspace --locked -- --test-threads=1` | Core storage/library/workspace + Tauri IPC ACL smoke & command registry tests |
| Server Unit Tests | `pnpm test:server` | Node test runner over `server/tests/*.test.mjs` (set `TEST_DATABASE_URL` for PostgreSQL integration tests) |
| Script Tests | `node --test scripts/*.test.mjs` | Release platforms, dev-data layout, Tectonic bundling, agent version, secret scanner |
| Secret Scan | `pnpm check:secrets` | Full git history scan for keys, tokens, passwords, and non-example SSH hosts |

CI (`.github/workflows/`) runs these checks on Windows, Apple Silicon macOS (including native WebKit/library/IPC verification), and Linux with PostgreSQL for server integration tests.
