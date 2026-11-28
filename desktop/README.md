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

## Design system

- Core brand tokens: `design/tokens.css` (shared with `site/`; `go test ./design/` checks site parity).
- App tokens: `ui/src/ds/theme.css` — every app colour, radius, shadow, spacing, type and motion value. Never redeclares a core name.
- Tailwind 4: `ui/src/styles.css` maps tokens via `@theme inline`. The default colour palette is reset (`bg-red-500` generates nothing); default type/radius/shadow names resolve to EFK values so stock shadcn components render in theme.
- shadcn: `components.json` (new-york). Add with `bunx shadcn@latest add <name>`; stock files land unedited in `ui/src/components/ui/`. Their `import { cn } from "cn"` is aliased to `ui/src/lib/utils.ts` in vite + tsconfig — do not install the `cn` package the CLI adds; revert `package.json`/`bun.lock` after `add`.
- `ui/src/components/ui/trace.tsx` (+ `collapsible.tsx`) is shadcn Trace from the radix-nova registry (new-york has none), adapted: lucide `ChevronRight` for `IconPlaceholder`, a `human` status, token text colours, pending lines without `opacity-60`, no height animation. Its `shimmer` / `shimmer-none` utilities live in `styles.css` (off under reduced motion).
- Guards (`bun test`): `ds/tokens.test.ts` (names/values, reduced motion), `ds/contrast.test.ts` (WCAG minimums), `ds/drift.test.ts` (T1–T10 drift rules + shadcn token check). Use token utilities (`bg-canvas`, `text-ink-2`, `rounded-lg`); no arbitrary literal values, colour literals, `transition-all`, or amber/periwinkle text.

## Build (local)

From repo root:

1. `GOOS= GOARCH= go build -o dist/efk-$(go env GOOS)-$(go env GOARCH) ./cmd/efk` (or `make desktop-check`)
2. `cd desktop && bun install`
3. `bun run tauri:build`

macOS builds an `.app` and a `.dmg`. Linux builds a `.deb` and an `.AppImage` (targets from `src-tauri/tauri.linux.conf.json`) and needs Rust plus the WebKitGTK packages listed at https://v2.tauri.app/start/prerequisites/, all under `desktop/src-tauri/target/release/bundle/`.

## Local update feed bootstrap (macOS)

After the merge that introduces the release hook, bootstrap once from a main checkout:

1. `bun desktop/scripts/publish-local.ts --init`
2. `bun desktop/scripts/publish-local.ts`

## Notes

- `scripts/prepare-sidecar.ts` copies `dist/efk-<os>-<arch>[.exe]` into `src-tauri/binaries/efk-<triple>[.exe]`; Tauri bundles it via `bundle.externalBin`.
- CI does not build/test `desktop/`; Linux builds (deb, AppImage) are verified locally; Windows desktop builds are unverified.
- Dock badge and chime (`ui/src/attention.ts`): the badge shows how many items sit in needs-you or blocked across all factories, and a short tone plays when an item newly enters either (it follows the Notifications toggle and stays silent while the window is focused on that factory). macOS shows the badge on the Dock icon. Linux shows it only where a Unity LauncherEntry consumer runs: tao loads `libunity` and sets the count only when libunity reports Unity running, for the desktop id `EFK.desktop` (the `productName`, matching the installed menu entry). Stock GNOME shows no badge. Windows shows no badge (tauri's `setBadgeCount` has no Windows support).
