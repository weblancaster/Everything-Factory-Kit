import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup as html } from "react-dom/server";
import { changedEdits, currentValue, fieldError, fieldKind, groupKeys, isLegacyError, loadConfig, setArgv, setYamlArgv, type SchemaKey } from "./config";
import { ConfigView } from "./screens/Config";
import { previewConfig, SCHEMA, SOURCES } from "./screens/config.fixtures";
import { parseRoute, settingsHash, switchHash } from "./routes";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");
const view = (state: string) => html(<ConfigView factoryId="f1" {...previewConfig(state)} />);
const key = (k: string) => SCHEMA.keys.find((x) => x.key === k)!;

test("AC1 fields come from the schema: a new key renders with no UI change", () => {
  const extra: SchemaKey = { key: "limits.brand_new", type: "integer", min: 2, default: 5, class: "operational", description: "Fresh key.", editable: true };
  const out = html(<ConfigView factoryId="f1" {...previewConfig("edit")} load={{ status: "ready", schema: { ...SCHEMA, keys: [...SCHEMA.keys, extra] }, sources: SOURCES, pending: 0 }} />);
  expect(text(out)).toContain("limits.brand_new");
  expect(text(out)).toContain("Fresh key.");
  expect(out).toMatch(/id="cfg-limits-brand-new"[^>]*value="5"/);
  const ro = html(<ConfigView factoryId="f1" {...previewConfig("edit")} load={{ status: "ready", schema: { ...SCHEMA, keys: [{ ...extra, editable: false }] }, sources: [], pending: 0 }} />);
  expect(text(ro)).not.toContain("limits.brand_new");
});

test("AC1 field kinds follow type/enum/items", () => {
  expect(fieldKind(key("approvals.self_approve.irreversible"))).toBe("toggle");
  expect(fieldKind(key("gates.baseline_red"))).toBe("select");
  expect(fieldKind(key("limits.max_workers"))).toBe("number");
  expect(fieldKind(key("sdlc.base_branches"))).toBe("list");
  expect(fieldKind(key("name"))).toBe("text");
  expect(groupKeys(SCHEMA.keys).map((g) => g.section)).toEqual(["name", "limits", "retries", "roles", "approvals", "gates", "sdlc"]);
});

test("AC2 each field shows value and source", () => {
  expect(currentValue(key("limits.max_workers"), SOURCES)).toEqual({ value: "4", source: "file" });
  expect(currentValue(key("sdlc.base_branches"), SOURCES)).toEqual({ value: "main", source: "default" });
  expect(currentValue({ ...key("limits.max_workers"), key: "x.y" }, [])).toEqual({ value: "1", source: "default" });
  const out = text(view("edit"));
  expect(out).toContain("from applied");
  expect(out).toContain("from edited");
});

test("AC3 safety keys flagged; approval keys show owner decision", () => {
  const out = text(view("edit"));
  expect(out).toContain("Safety · needs apply");
  expect(out).toContain("Owner decision");
  expect(out).toContain("Operational · next run");
});

test("AC5 invalid values show a field error and disable Review", () => {
  expect(fieldError(key("limits.max_workers"), "0")).toBe("Must be at least 1.");
  expect(fieldError(key("limits.max_workers"), "abc")).toBe("Enter a whole number.");
  expect(fieldError(key("gates.baseline_red"), "nope")).toContain("Pick one of");
  expect(fieldError(key("name"), "--config")).toBe("Values cannot start with -.");
  expect(fieldError(key("name"), "Fábrica ✓")).toBeNull();
  const out = view("invalid");
  expect(out).toContain('aria-invalid="true"');
  expect(text(out)).toContain("That value isn't valid");
  expect(out).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?Review changes/);
});

test("AC6 review opens the SlideOver with the dry-run diff before Save", () => {
  const out = view("review");
  expect(out).toContain("data-slideover");
  expect(text(out)).toContain("limits.max_workers 4 → 6");
  expect(text(out)).toContain("Save to file");
  expect(text(out)).toContain("stay inactive until you approve");
  expect(view("edit")).not.toContain("data-slideover");
});

test("AC7 conflict banner offers Reload", () => {
  const out = text(view("conflict"));
  expect(out).toContain("The file changed since you opened it");
  expect(out).toContain("Reload");
});

test("AC8 apply pending shows the full diff and labels earlier changes", () => {
  const out = text(view("pending"));
  expect(out).toContain("Apply pending");
  expect(out).toContain("roles.reviewer.harness codex → pi");
  expect(out).toContain("Pending before this save");
  expect(out).toContain("Approve and apply");
  expect(out).toContain("takes effect at the next run");
  expect(text(view("applypending"))).toContain("Safety changes are already waiting for approval");
});

test("AC11 legacy efk: read-only values, notice, no edit controls", async () => {
  const out = view("legacy");
  expect(text(out)).toContain("Read-only: this efk can't edit config");
  expect(out).not.toMatch(/<input|<select|<textarea|Review changes/);
  const call = async (_c: string, a?: Record<string, unknown>) => {
    const argv = a?.argv as string[];
    if (argv[1] === "show") return SOURCES;
    throw { code: "USAGE", message: "usage: efk config show | diff | check | docs" };
  };
  expect((await loadConfig(call, "f1")).status).toBe("legacy");
  expect(isLegacyError({ code: "COMMAND_FAILED", message: "flag provided but not defined: -json" })).toBe(true);
  expect(isLegacyError({ code: "CONFIG_INVALID", message: "x" })).toBe(false);
});

test("argv: set pairs carry the load sha; raw uses stdin; only changed keys are sent", () => {
  const sha = SCHEMA.file_sha256;
  expect(setArgv(sha, { "limits.max_workers": "6" }, true)).toEqual(["config", "set", "--expect-sha", sha, "--dry-run", "--", "limits.max_workers", "6"]);
  expect(setYamlArgv(sha, false)).toEqual(["config", "set", "--yaml", "-", "--expect-sha", sha]);
  expect(changedEdits(SCHEMA.keys, SOURCES, { "limits.max_workers": "4", name: "x" })).toEqual({ name: "x" });
});

test("AC10 raw tab and routes", () => {
  expect(view("raw")).toMatch(/<textarea[^>]*id="cfg-raw"/);
  expect(text(view("raw"))).toContain("keep low on laptops");
  expect(parseRoute(settingsHash("a b"))).toEqual({ kind: "settings", id: "a b" });
  expect(parseRoute("#settings")).toEqual({ kind: "settings", id: null });
  expect(switchHash({ kind: "settings", id: "a" }, "b")).toBe(settingsHash("b"));
});

test("AC12 design system only in new files", () => {
  for (const f of ["config.ts", "screens/Config.tsx", "screens/config.fixtures.ts"]) {
    const src = readFileSync(join(import.meta.dir, f), "utf8");
    expect(src).not.toMatch(/className="[^"]*\[[^\]]+\]/);
    expect(src).not.toContain("style={");
  }
});
