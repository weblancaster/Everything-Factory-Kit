// All-factories fixtures for tests and the browser preview (`#factories?state=<name>`).
import { EFK_UPDATE_COPY } from "@/efkUpdate";
import type { FactoryRow } from "@/factories";
import { FULL, PARTIAL, LONG_UNICODE } from "./overview.fixtures";

export const PREVIEW_FACTORIES: FactoryRow[] = [
  { id: "efk-self", name: "Everything Factory Kit", root: "/Users/me/Code/Everything-Factory-Kit", valid: true, missing: false, running: true },
  { id: "site", name: LONG_UNICODE, root: "/Users/me/Code/very/deeply/nested/folder/structure/for/the/marketing-site-日本語", valid: true, missing: false, running: false },
  { id: "old-repo", name: "old-repo", root: "/Users/me/Code/old-repo", valid: false, missing: false, running: false },
];
const MISSING: FactoryRow = { id: "gone", name: "gone", root: "/Volumes/usb/gone", valid: false, missing: true };
const QUIET: FactoryRow = { id: "docs", name: "docs", root: "/Users/me/Code/docs", valid: true, missing: false };
const SLOW: FactoryRow = { id: "slow", name: "slow (still loading)", root: "/Users/me/Code/slow", valid: true, missing: false };

/** Registry rows for a preview state: many (default) | all | one | empty | loading | error. */
export function previewRows(state: string): FactoryRow[] {
  switch (state) {
    case "one": return [PREVIEW_FACTORIES[0]];
    case "empty": return [];
    case "all": return [...PREVIEW_FACTORIES, MISSING, QUIET, SLOW];
    default: return PREVIEW_FACTORIES;
  }
}

const never = () => new Promise<never>(() => undefined);

/** Fake Tauri invoke for the browser preview: `site` errors, `slow` never answers, `docs` is not installed. */
export function previewInvoke(state: string) {
  return async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (cmd === "factories") {
      if (state === "loading") return never();
      if (state === "error") throw { code: "NOT_INSTALLED", message: "efk not found", remediation: EFK_UPDATE_COPY.notInstalled };
      return { factories: previewRows(state), factories_path: "/Users/me/.config/efk/factories.json" };
    }
    if (cmd === "overview") {
      const id = args?.id;
      if (id === "site") throw { code: "NOT_A_FACTORY", message: "not a factory", remediation: "Run `efk init` in this folder." };
      if (id === "slow") return never();
      if (id === "docs") return { ...PARTIAL, daemon: { installed: false, label: "" } };
      return FULL;
    }
    if (cmd === "daemon_install") return null;
    if (cmd === "run_action") {
      const argv = (args?.argv ?? []) as string[];
      if (argv[0] === "daemon" && argv[1] === "status") return { installed: true, running: true };
      if (argv[0] === "config" && argv[1] === "show") return { limits: { max_workers: 2 } };
      if (argv[0] === "pending") return [];
      return { ok: true };
    }
    throw { code: "COMMAND_FAILED", message: `preview: ${cmd}` };
  };
}
