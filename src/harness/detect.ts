import { existsSync } from "node:fs";
import { join } from "node:path";
import { EfkError } from "../errors";
import { harnessAdapterById, harnessAdapters } from "./registry";
import type { HarnessFs } from "./types";

export type HarnessDetection = {
  id: string;
  source: "override" | "env" | "none";
  signals: string[];
};

export function detectHarness(env: NodeJS.ProcessEnv, root: string, fs: HarnessFs = { root, exists: (path) => existsSync(join(root, path)) }): HarnessDetection {
  const override = env.EFK_HARNESS_ADAPTER?.trim();
  if (override) {
    if (override === "none") return { id: "none", source: "override", signals: ["EFK_HARNESS_ADAPTER=none"] };
    const adapter = harnessAdapterById(override, env);
    if (!adapter)
      throw new EfkError("HARNESS_UNKNOWN", `unknown harness adapter: ${override}`, "Set EFK_HARNESS_ADAPTER to a registered adapter id or `none`. Run `efk harness --json` to list detection details.");
    const detection = adapter.detect(env, fs) ?? { signals: ["EFK_HARNESS_ADAPTER override"] };
    return { id: adapter.id, source: "override", signals: detection.signals };
  }

  for (const adapter of harnessAdapters(env)) {
    const detection = adapter.detect(env, fs);
    if (detection) return { id: adapter.id, source: "env", signals: detection.signals };
  }
  return { id: "none", source: "none", signals: [] };
}
