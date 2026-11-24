import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { askArgv, REQUEST_TITLE_RUNES, requestTitle, MAX_REQUEST_BYTES, planRoleOf, requestErrorCopy, sendRequest, suggestedId, utf8Bytes, validatePlanId, validateRequest } from "./request";

test("askArgv: stdin only, optional id", () => {
  expect(askArgv()).toEqual(["ask", "--file", "-"]);
  expect(askArgv("")).toEqual(["ask", "--file", "-"]);
  expect(askArgv("  my-plan ")).toEqual(["ask", "--file", "-", "--id", "my-plan"]);
});

test("validateRequest: empty, whitespace, byte cap (UTF-8)", () => {
  expect(validateRequest("")).toBe("Describe what you want built.");
  expect(validateRequest(" \n\t ")).toBe("Describe what you want built.");
  expect(validateRequest("build x")).toBeNull();
  expect(validateRequest("a".repeat(MAX_REQUEST_BYTES))).toBeNull();
  expect(validateRequest("a".repeat(MAX_REQUEST_BYTES + 1))).toBe("Too long (max 64 KB).");
  expect(utf8Bytes("é")).toBe(2);
  expect(validateRequest("é".repeat(MAX_REQUEST_BYTES / 2 + 1))).toBe("Too long (max 64 KB).");
});

test("validatePlanId mirrors Go idRe; optional", () => {
  expect(validatePlanId("")).toBeNull();
  expect(validatePlanId("my_plan-2")).toBeNull();
  for (const bad of ["a:b", "a b", "a.b", "-", "é"]) expect(validatePlanId(bad)).not.toBeNull();
  expect(validatePlanId("-x")).not.toBeNull(); // Rust refuses a leading '-' (flag-like)
});

test("suggestedId mirrors plan.Slug, with the request-<hex8> fallback hint", () => {
  expect(suggestedId("Add a Hello file!")).toBe("add-a-hello-file");
  expect(suggestedId("x".repeat(50))).toBe("x".repeat(40));
  expect(suggestedId("???")).toBe("request-…");
  expect(suggestedId("")).toBe("");
});

test("planRoleOf: null while unknown, true/false from config roles", () => {
  expect(planRoleOf(undefined)).toBeNull();
  expect(planRoleOf({ engineer: { stage: "PRODUCE" } })).toBe(false);
  expect(planRoleOf({ planner: { stage: "PLAN" }, engineer: {} })).toBe(true);
});

test("requestErrorCopy covers the known codes and falls back", () => {
  for (const c of ["CONFIG_NOT_APPLIED", "PLAN_ROLE_MISSING", "PLAN_EXISTS", "ASK_INVALID", "WORKER_FORBIDDEN", "BOARD_LOCKED", "ACTION_REJECTED", "USAGE"]) {
    expect(requestErrorCopy({ code: c, message: "m" }).length).toBeGreaterThan(5);
  }
  expect(requestErrorCopy({ code: "X", message: "m", remediation: "do r" })).toBe("do r");
  expect(requestErrorCopy({ code: "X", message: "m" })).toBe("m");
});

test("sendRequest: sends the text on stdin with ask --file -; never approves", async () => {
  const calls: { cmd: string; args?: Record<string, unknown> }[] = [];
  const call = async (cmd: string, args?: Record<string, unknown>) => { calls.push({ cmd, args }); return { plan_id: "ask-hello", queued: ["ask-hello.plan"] }; };
  const r = await sendRequest(call, "f1", "  build x\n\nmore  ", "hello");
  expect(r).toEqual({ ok: true, planId: "hello" });
  expect(calls).toEqual([{ cmd: "run_action", args: { id: "f1", argv: ["ask", "--file", "-", "--id", "hello"], stdin: "build x\n\nmore" } }]);
  const r2 = await sendRequest(call, "f1", "???", "");
  expect(r2).toEqual({ ok: true, planId: "hello" }); // id from the CLI answer (ask-<id>)
  for (const c of calls) expect(["plan", "approve", "apply"]).not.toContain((c.args!.argv as string[])[0]);
});

test("sendRequest: invalid input never calls; errors are normalized", async () => {
  let n = 0;
  const call = async () => { n++; throw { code: "PLAN_EXISTS", message: "plan ask-x already exists" }; };
  expect(await sendRequest(call, "f1", "   ", "")).toEqual({ ok: false, error: { code: "INVALID", message: "Describe what you want built." } });
  expect(await sendRequest(call, "f1", "x", "a:b")).toMatchObject({ ok: false, error: { code: "INVALID" } });
  expect(n).toBe(0);
  expect(await sendRequest(call, "f1", "x", "")).toMatchObject({ ok: false, error: { code: "PLAN_EXISTS" } });
  expect(n).toBe(1);
});

test("requestTitle runs the Go case table (internal/plan/testdata/request_titles.json)", () => {
  const cases = JSON.parse(readFileSync(new URL("../../../internal/plan/testdata/request_titles.json", import.meta.url), "utf8")) as { name: string; in: string; want: string }[];
  expect(cases.length).toBeGreaterThan(5);
  for (const c of cases) {
    expect([c.name, requestTitle(c.in)]).toEqual([c.name, c.want]);
    expect(Array.from(requestTitle(c.in)).length).toBeLessThanOrEqual(REQUEST_TITLE_RUNES);
  }
});

test("requests carry no autonomy: no autonomy exports; sendRequest sends plain ask only", async () => {
  const mod = await import("./request");
  for (const gone of ["askAutonomousArgv", "AUTONOMY_PROBE_ARGV", "autonomyVisible", "autonomousNote", "previewAutonomous", "AUTONOMOUS_CEILING"]) expect(gone in mod).toBe(false);
  const calls: string[][] = [];
  await sendRequest(async (_c, args) => { calls.push((args as { argv: string[] }).argv); return { plan_id: "ask-x" }; }, "f1", "x", "x");
  expect(calls).toEqual([["ask", "--file", "-", "--id", "x"]]);
});
