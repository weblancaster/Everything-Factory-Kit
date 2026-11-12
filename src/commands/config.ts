import { loadEffectiveUserConfig } from "../user-config";

export type ConfigView = {
  path: string;
  model: { value: string | null; source: "env" | `user:${string}` | "default" };
  autonomy: { default: { value: "on" | "off"; source: `user:${string}` | "default" } };
};

export function configView(): ConfigView {
  const resolved = loadEffectiveUserConfig();
  return {
    path: resolved.path,
    model: { value: resolved.model, source: resolved.modelSource },
    autonomy: { default: { value: resolved.autonomyDefault, source: resolved.autonomyDefaultSource } },
  };
}

export function configText(view: ConfigView): string {
  return [
    `path: ${view.path}`,
    `model: ${view.model.value ?? "(none)"} (${view.model.source})`,
    `autonomy.default: ${view.autonomy.default.value} (${view.autonomy.default.source})`,
    "",
  ].join("\n");
}
