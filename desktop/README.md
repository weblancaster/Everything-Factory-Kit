# EFK Desktop (Tauri)

Local desktop wrapper for EFK.

> **Broken until ported to the Go binary.** This app drives the old TypeScript CLI, which has been removed; it has not been ported to the Go `efk` binary yet.

## Build (local)

From repo root:

1. `bun run build:bin`
2. `cd desktop && bun install`
3. `bun run typecheck`
4. `bun run tauri:build`

This creates a macOS `.app` and `.dmg` under `desktop/src-tauri/target/release/bundle/`.

## Local update feed bootstrap (macOS)

After the merge that introduces the release hook, bootstrap once from a main checkout:

1. `bun desktop/scripts/publish-local.ts --init`
2. `bun desktop/scripts/publish-local.ts`

Install the published `EFK.app` and future merges will trigger detached local publish runs when `~/.efk/updates/enabled` exists.

## Notes

- Sidecar prepare script copies `dist/efk-<os>-<arch>[.exe]` into `desktop/src-tauri/binaries/efk-<triple>[.exe]`.
- Tauri bundles that sidecar via `bundle.externalBin: ["binaries/efk"]`; at runtime the app resolves it as `<current_exe_dir>/efk[.exe]`.
- `design/tokens.css` is copied into `desktop/ui/tokens.css` at build time.
- CI does not build/test `desktop/`; Linux/Windows desktop builds are unverified in this PR.
