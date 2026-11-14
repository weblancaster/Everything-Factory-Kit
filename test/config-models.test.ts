import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const cfg = Bun.YAML.parse(readFileSync(join(import.meta.dir, "..", ".factory/config/factory.yaml"), "utf8")) as {
  adapters: Record<string, { model: string }>;
  skills?: { audit_model?: string };
  budgets?: { max_active_runs?: number };
  autonomy?: { allow?: boolean };
};

test("approved model routing", () => {
  expect(cfg.adapters["pi-build"]?.model).toBe("github-copilot/claude-sonnet-5.5");
  expect(cfg.adapters["pi-review"]?.model).toBe("github-copilot/gpt-5.6-sol");
  expect(cfg.adapters["pi-plan-review"]?.model).toBe("github-copilot/gpt-5.6-sol");
  expect(cfg.skills?.audit_model).toBe("github-copilot/claude-sonnet-5.5");
});

test("builder and reviewer are different model families", () => {
  const fam = (m = "") => m.split("/").pop()?.split("-")[0];
  expect(fam(cfg.adapters["pi-build"]?.model)).not.toBe(fam(cfg.adapters["pi-review"]?.model));
});

test("founder-kept settings: max_active_runs 6 and autonomy allowed", () => {
  expect(cfg.budgets?.max_active_runs).toBe(6);
  expect(cfg.autonomy?.allow).toBe(true);
});
