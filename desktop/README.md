# EFK Desktop (Tauri)

Local desktop wrapper for EFK. The window runs a Vite + React UI from `desktop/ui`.

> **Foundation only.** The UI shows a single screen (title and app version). The Rust commands in
> `src-tauri` still target the old TypeScript CLI and are not wired into the UI; porting them to the
> Go `efk` binary is separate work.

## Develop

From `desktop/`:

1. `bun install`
2. `bun run dev` — UI in a browser at http://localhost:1420 (shows "Browser preview")
3. `bun run tauri dev` — same UI inside the desktop window (shows "Desktop app v<version>")

Checks: `bun run typecheck`, `bun test`, `bun run build` (outputs `ui/dist`).

## Layout

- `ui/index.html`, `ui/src/main.tsx` — Vite entry; mounts React into `#root`.
- `ui/src/App.tsx` — the foundation screen. `ui/src/runtime.ts` detects Tauri vs browser.
- `vite.config.ts` — root `ui`, dev port 1420 (fixed; Tauri `devUrl` points at it), build to `ui/dist`.
- Design tokens are imported straight from `design/tokens.css`; no copy step.

## Build (local)

From repo root:

1. `bun run build:bin`
2. `cd desktop && bun install`
3. `bun run tauri:build`

This creates a macOS `.app` and `.dmg` under `desktop/src-tauri/target/release/bundle/`.

## Local update feed bootstrap (macOS)

After the merge that introduces the release hook, bootstrap once from a main checkout:

1. `bun desktop/scripts/publish-local.ts --init`
2. `bun desktop/scripts/publish-local.ts`

## Notes

- `scripts/prepare-sidecar.ts` copies `dist/efk-<os>-<arch>[.exe]` into `src-tauri/binaries/efk-<triple>[.exe]`; Tauri bundles it via `bundle.externalBin`.
- CI does not build/test `desktop/`; Linux/Windows desktop builds are unverified.
