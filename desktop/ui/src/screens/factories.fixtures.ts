// All-factories fixtures for tests and the browser preview (`#factories?state=<name>`).
import { EFK_UPDATE_COPY } from "@/efkUpdate";
import type { FactoryRow } from "@/factories";
import type { Pack, PackEntry } from "@/market";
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

/** Browser-preview Marketplace: two packs; the first sets every optional field a pack can carry. */
export const PREVIEW_PACKS: Pack[] = [
  {
    schema: 2, id: "weekly-newsletter", name: "Weekly newsletter", summary: "Drafts and checks a weekly email newsletter.", author: { kind: "github", value: "alice" },
    goals: ["Send one newsletter every week", "Keep the tone friendly"],
    never_without_me: ["send anything to subscribers"],
    constraints: ["Keep it under 500 words"],
    workflows: [{
      id: "newsletter", name: "Newsletter", trigger: "Every Monday", schedule: "0 9 * * 1",
      steps: [
        { do: "Collect last week's links", outputs: ["links.md"], human_decides: false },
        { do: "Draft the newsletter", inputs: ["links.md"], outputs: ["draft.md"], tool: "gh" },
        { do: "I approve and send it", human_decides: true },
      ],
      checked_by: "editor", done_when: "A draft is ready for review", ships_to: "the email tool",
    }],
  },
  {
    schema: 2, id: "go-service", name: "Go service: plan, build, review, ship", summary: "Plans each change, builds it on a branch, has a second model review it and opens a PR you merge.", author: { kind: "website", value: "https://everythingfactory.io" },
    goals: ["Ship small, reviewed changes"],
    workflows: [
      { id: "ship-pr", name: "Ship a PR", trigger: "A request is filed", steps: [{ do: "Plan the change" }, { do: "Build it on a branch" }, { do: "Open a pull request" }], done_when: "The PR is open" },
      { id: "triage", name: "Triage issues", trigger: "A new issue arrives", steps: [{ do: "Label the issue" }], done_when: "The issue has a label" },
    ],
  },
];
export const PREVIEW_ENTRIES: PackEntry[] = PREVIEW_PACKS.map((p, i) => ({
  id: p.id, name: p.name, summary: p.summary, author: p.author ?? { kind: "github", value: "unknown" }, workflows: p.workflows.length, sha256: String(i + 1).repeat(64),
}));
const MARKET_UNREACHABLE = {
  code: "MARKET_UNREACHABLE", message: "could not read the pack registry",
  remediation: "Check your internet connection and try again; the pack registry is https://github.com/weblancaster/efk-packs.",
};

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
    if (cmd === "market_action") {
      // `?state=market-error` reaches here as "market": the preview state stops at the first non-letter.
      if (state === "market" || state === "market-error") throw MARKET_UNREACHABLE;
      const argv = (args?.argv ?? []) as string[];
      if (argv[1] === "list") return { registry: "weblancaster/efk-packs", packs: PREVIEW_ENTRIES };
      const i = PREVIEW_ENTRIES.findIndex((e) => e.id === argv[2]);
      if (argv[1] === "show" && i >= 0) return { entry: PREVIEW_ENTRIES[i], pack: PREVIEW_PACKS[i] };
      throw { code: "MARKET_PACK_NOT_FOUND", message: `no pack ${argv[2]}`, remediation: "Pick a pack from the Marketplace list." };
    }
    if (cmd === "daemon_install") return null;
    if (cmd === "run_action") {
      const argv = (args?.argv ?? []) as string[];
      if (argv[0] === "daemon" && argv[1] === "status") return { installed: true, running: true };
      if (argv[0] === "config" && argv[1] === "show") return { limits: { max_workers: 2 } };
      if (argv[0] === "pending") return [];
      if (argv[0] === "pack" && argv[1] === "export") return { ...PREVIEW_PACKS[0], author: undefined };
      if (argv[0] === "pack" && argv[1] === "publish") {
        const id = (JSON.parse(String(args?.stdin ?? "{}")) as { id?: string }).id ?? "pack";
        return { pr_url: "https://github.com/weblancaster/efk-packs/pull/7", id, updated: false, author: { kind: "github", value: "alice" }, key_file: "/home/you/.config/efk/pack-keys.json" };
      }
      return { ok: true };
    }
    throw { code: "COMMAND_FAILED", message: `preview: ${cmd}` };
  };
}
