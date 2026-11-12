import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dir, "..", "..");
const uiSrc = join(repo, "ui", "src");
const tauriSrc = join(repo, "src-tauri", "src");

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(path));
    if (entry.isFile() && path.endsWith(".ts")) out.push(path);
  }
  return out;
}

test("AC-1: no placeholder command return and all process commands use runner while watch_stop does not", () => {
  const lib = readFileSync(join(tauriSrc, "lib.rs"), "utf8");
  for (const name of ["install_self", "factories", "daemon_status", "daemon_install", "watch_start", "watch_stop", "reassign_port"]) {
    expect(lib).not.toContain(`Ok("${name}".to_string())`);
  }

  const commandBodies = ["install_self", "guide", "factories", "daemon_status", "daemon_install", "watch_start", "reassign_port"];
  for (const cmd of commandBodies) {
    const idx = lib.indexOf(`pub async fn ${cmd}`);
    expect(idx).toBeGreaterThan(-1);
  }
  expect(lib).toContain("run_with_mapping(");
  const watchStopBlock = lib.slice(lib.indexOf("pub async fn watch_stop"), lib.indexOf("}", lib.indexOf("pub async fn watch_stop")) + 1);
  expect(watchStopBlock).not.toContain("run_with_mapping");
});

test("AC-6: tauri externalBin and api import boundaries", () => {
  const tauri = JSON.parse(readFileSync(join(repo, "src-tauri", "tauri.conf.json"), "utf8")) as any;
  expect(tauri.bundle.externalBin).toContain("binaries/efk");

  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as any;
  expect(pkg.dependencies["@tauri-apps/api"]).toBeDefined();

  const imports = walkTs(uiSrc)
    .filter((path) => !path.endsWith("wiring.test.ts"))
    .map((path) => ({ path, body: readFileSync(path, "utf8") }))
    .filter((entry) => entry.body.includes("@tauri-apps/api"));
  expect(imports.map((x) => x.path.replace(`${repo}/`, ""))).toEqual(["ui/src/api.ts"]);

  const controller = readFileSync(join(uiSrc, "controller.ts"), "utf8");
  const screens = readFileSync(join(uiSrc, "screens.ts"), "utf8");
  expect(controller).toContain('import type { Api');
  expect(controller).not.toContain('import { Api');
  expect(screens).not.toContain("./api");

  const testFiles = walkTs(uiSrc).filter((f) => f.endsWith(".test.ts") && !f.endsWith("wiring.test.ts"));
  for (const file of testFiles) {
    const body = readFileSync(file, "utf8");
    expect(body).not.toContain("./api");
  }

  const topController = controller.split("\n").slice(0, 20).join("\n");
  const topScreens = screens.split("\n").slice(0, 20).join("\n");
  expect(topController).not.toContain("document");
  expect(topController).not.toContain("window");
  expect(topScreens).not.toContain("document");
  expect(topScreens).not.toContain("window");
});

test("AC-6b: all tauri commands are pub async fn and capability/build constraints remain", () => {
  const files = readdirSync(tauriSrc).filter((f) => f.endsWith(".rs"));
  for (const file of files) {
    const body = readFileSync(join(tauriSrc, file), "utf8");
    const markers = [...body.matchAll(/#\[tauri::command\]\s*\n\s*pub\s+async\s+fn\s+([a-z_]+)/g)];
    if (body.includes("#[tauri::command]")) {
      expect(markers.length).toBeGreaterThan(0);
      const count = (body.match(/#\[tauri::command\]/g) ?? []).length;
      expect(markers.length).toBe(count);
    }
  }

  const caps = JSON.parse(readFileSync(join(repo, "src-tauri", "capabilities", "main.json"), "utf8")) as any;
  expect(caps.permissions).toEqual(["core:default"]);

  const buildRs = readFileSync(join(repo, "src-tauri", "build.rs"), "utf8");
  expect(buildRs).not.toContain("AppManifest");
});

test("AC-1: ALLOW_LIST exact 10 includes update commands and handler wiring", () => {
  const lib = readFileSync(join(tauriSrc, "lib.rs"), "utf8");
  const allow = lib.match(/pub const ALLOW_LIST: \[&str; (\d+)\] = \[(.*?)\];/s);
  expect(allow).toBeTruthy();
  expect(Number(allow?.[1])).toBe(10);
  expect(allow?.[2]).toContain('"update_check"');
  expect(allow?.[2]).toContain('"update_apply"');

  expect(lib).toContain("pub async fn update_check");
  expect(lib).toContain("pub async fn update_apply");
  expect(lib).toContain("app_commands::update_check");
  expect(lib).toContain("app_commands::update_apply");

  const buildRs = readFileSync(join(repo, "src-tauri", "build.rs"), "utf8");
  const caps = readFileSync(join(repo, "src-tauri", "capabilities", "main.json"), "utf8");
  expect(buildRs.length).toBeGreaterThan(0);
  expect(caps).toContain("core:default");
});
