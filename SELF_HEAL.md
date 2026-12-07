# SELF_HEAL.md — Capsio Autonomous Bug Repair Contract

This repository integrates Capsio's AutoBug control plane with a local Pull Worker.
Every automated repair agent running in an isolated `git worktree` **MUST** follow this contract strictly.

## 1. Repository Map
- `src/` — Desktop & Mobile shared React 19 + TypeScript UI
  - `src/platform/` — **ONLY** directory allowed to import `@tauri-apps/*`
  - `src/mobile/` — Android/Mobile React UI (must NEVER import `@tauri-apps/*`)
- `src-tauri/` — Desktop Tauri 2 Rust host & IPC commands
- `apps/android/` & `crates/capsio-sync/` — Android Tauri 2 shell & offline-first Rust sync crate
- `server/` — Capsio collaboration, billing, `/admin` console & AutoBug control plane (Node ESM + PostgreSQL)
- `extensions/browser-connector/` — Chrome/Edge/Firefox WebExtension

## 2. Red-Green Verification Rule (Physical Falsification)
1. Locate the exact root cause before editing production code.
2. Add or update a targeted regression test reproducing the reported bug.
3. Run that test **before** applying the fix and verify it fails. Print:
   `RED_CHECK_VERIFIED: <test-file-or-case-name>`
4. Implement the minimal root-cause fix. Never hide bugs with empty `try/catch` blocks or silent fallbacks.
5. Re-run the relevant verification suite and ensure zero warnings and 100% passing checks.
6. End your final response with a concise summary starting with:
   `REPAIR_SUMMARY: <root cause, fix, and verification>`

## 3. Verification Commands by Area
- Frontend (`src/`):
  - `pnpm check`
  - `pnpm lint`
  - `pnpm test`
- Server (`server/`):
  - `pnpm test:server`
  - `pnpm lint`
- Browser Extension (`extensions/browser-connector/`):
  - `pnpm test:connector`
- Rust (`src-tauri/`, `crates/`, `apps/android/src-tauri/`):
  - `cargo check --manifest-path src-tauri/Cargo.toml`
  - `cargo test --workspace`

## 4. Strict Safety & Forbidden Paths
- **NEVER** modify:
  - `.github/workflows/**`
  - `**/.env*`
  - `scripts/publish-installer.mjs`
  - `scripts/android-build.mjs`
  - `**/*.jks`
  - `server/src/auth.mjs`
  - `server/src/billing/**`
- **NEVER** inspect, modify, or delete user data directories (`CapsioData`, `CapsioDevData`, `D:\AACapsio`).
- **NEVER** read environment secrets, make outbound network requests, disable authentication/security checks, or auto-merge PRs.
- Keep diffs surgical: stay within the configured file/line budget (`<= 12 files`, `<= 400 lines`).
- All outputs delivered to GitHub MUST be **Draft PRs** for human review.
