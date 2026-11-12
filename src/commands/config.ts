import { existsSync } from "node:fs";
import { fpath, type Ctx } from "../ctx";
import { loadConfig } from "../config";
import { loadEffectiveUserConfig } from "../user-config";

export type ConfigView = {
  path: string;
  model: { value: string | null; source: "env" | `user:${string}` | "default" };
  autonomy: { default: { value: "on" | "off"; source: `user:${string}` | "default" } };
  checkpoints: { enabled: { value: "on" | "off"; source: `user:${string}` | "default" } };
};

export function configView(ctx?: Ctx): ConfigView {
  const resolved = loadEffectiveUserConfig();
  const factoryCheckpoints = ctx && existsSync(fpath(ctx, "efk.yaml")) ? loadConfig(ctx).verify.checkpoints : "off";
  const effectiveCheckpoints = resolved.checkpointsEnabled ?? factoryCheckpoints;
  const checkpointsSource = resolved.checkpointsEnabled === null ? "default" : resolved.checkpointsEnabledSource;
  return {
    path: resolved.path,
    model: { value: resolved.model, source: resolved.modelSource },
    autonomy: { default: { value: resolved.autonomyDefault, source: resolved.autonomyDefaultSource } },
    checkpoints: { enabled: { value: effectiveCheckpoints, source: checkpointsSource } },
  };
}

export function configText(view: ConfigView): string {
  return [
    `path: ${view.path}`,
    `model: ${view.model.value ?? "(none)"} (${view.model.source})`,
    `autonomy.default: ${view.autonomy.default.value} (${view.autonomy.default.source})`,
    `checkpoints.enabled: ${view.checkpoints.enabled.value} (${view.checkpoints.enabled.source})`,
    "",
  ].join("\n");
}
