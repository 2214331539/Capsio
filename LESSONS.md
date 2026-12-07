# LESSONS.md — Capsio Engineering & AutoBug Memory

Durable architectural rules and post-mortems distilled from past fixes. Read before editing code.

- **Platform Boundary**: Only files under `src/platform/` may import `@tauri-apps/*`. Never import `@tauri-apps/*` inside `src/mobile/`, `src/features/`, or `src/components/`.
- **ESLint Zero-Warning Policy**: `pnpm lint` runs with `--max-warnings=0` across `src`, `server/src`, and `server/tests`. Keep imports, types, and unused variables spotless.
- **Backward Compatibility for Error Reports**: `server/src/errors.mjs` exports `scrub`, `cleanReport`, `fingerprint`, `allowReport`, and `recordError` which are covered by `server/tests/errors.test.mjs` and legacy `/admin/api/errors`. Preserve these contracts whenever extending AutoBug ingestion.
- **Admin Console CSP**: `server/admin/` is zero-build Vanilla ESM served with `default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:`. Never introduce external CDN scripts, inline event handlers (`onclick=...`), or unescaped HTML interpolation (always wrap untrusted values in `esc(...)`).
- **Desktop Tauri Commands**: Adding any new `#[tauri::command]` in `src-tauri/src/` requires registering it in three places: `src-tauri/src/lib.rs` (`generate_handler!`), `src-tauri/build.rs` (`COMMANDS`), and `src-tauri/capabilities/main.json` (`allow-<kebab-name>`).
