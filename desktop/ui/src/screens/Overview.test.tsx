import { expect, test } from "bun:test";
import { STAGE_META, ago, recentStatus } from "./Overview";
import { defaultStage, keepSelection, nextTab, stageItems } from "./overviewLayout";
import { EMPTY, FULL } from "./overview.fixtures";
import { pickFactory, previewProps } from "./OverviewScreen";
import { previewStateFor } from "../App";

test("helpers: status mapping, relative time, factory pick, preview routing", () => {
  expect(recentStatus("released")).toEqual({ status: "ok", label: "Released" });
  expect(recentStatus("blocked_human").label).toBe("Needs you");
  expect(recentStatus("verified_fail").label).toBe("Retrying");
  expect(recentStatus("weird").label).toBe("Queued");
  const now = "2026-11-17T12:00:00Z";
  expect(ago("2026-11-17T11:59:30Z", now)).toBe("just now");
  expect(ago("2026-11-17T11:00:00Z", now)).toBe("1 h ago");
  expect(ago("2026-11-15T12:00:00Z", now)).toBe("2 d ago");
  expect(ago("2026-11-17T13:00:00Z", now)).toBe("just now");
  expect(ago(null, now)).toBe("");
  expect(ago("garbage", now)).toBe("");
  expect(pickFactory([{ id: "a", name: "", valid: false, missing: false }, { id: "b", name: "B", valid: true, missing: false }])?.id).toBe("b");
  expect(pickFactory([])).toBeNull();
  expect(previewStateFor("#overview?state=empty")).toBe("empty");
  expect(previewStateFor("")).toBe("full");
  expect(previewProps("notfactory").error?.code).toBe("NOT_A_FACTORY");
});

test("stageItems, defaultStage, keepSelection, nextTab (AC-5, AC-6)", () => {
  const queued = FULL.stages.find((s) => s.id === "queued")!;
  const { shown, more } = stageItems(queued);
  expect(shown.length).toBe(3);
  expect(more).toBe(3);
  const big = { ...queued, count: 9, items: Array.from({ length: 8 }, (_, i) => ({ ...queued.items[0], id: `x${i}` })) };
  expect(stageItems(big).shown.length).toBe(8);
  expect(stageItems(big).more).toBe(1);
  for (const s of EMPTY.stages) expect(stageItems(s)).toEqual({ shown: [], more: 0 });
  expect(defaultStage(FULL.stages)).toBe("planning");
  expect(defaultStage(EMPTY.stages)).toBe("planning");
  expect(defaultStage(FULL.stages.map((s) => (s.id === "planning" ? { ...s, count: 0 } : s)))).toBe("queued");
  expect(keepSelection("building", EMPTY.stages)).toBe("building");
  expect(keepSelection(null, FULL.stages)).toBe("planning");
  expect(keepSelection("bogus" as never, FULL.stages)).toBe("planning");
  expect(nextTab(5, "ArrowRight")).toBe(0);
  expect(nextTab(0, "ArrowLeft")).toBe(5);
  expect(nextTab(3, "Home")).toBe(0);
  expect(nextTab(3, "End")).toBe(5);
  expect(nextTab(3, "x")).toBe(3);
});

test("planIdOf strips the plan: and plan-blocked: prefixes; plan show takes the bare id", async () => {
  const { planIdOf } = await import("./TaskActions");
  expect(planIdOf("plan:p1")).toBe("p1");
  expect(planIdOf("p1")).toBe("p1");
  expect(planIdOf("plan-blocked:billing")).toBe("billing");
  const { planShowArgv } = await import("@/actions");
  expect(planShowArgv(planIdOf("plan-blocked:billing"))).toEqual(["plan", "show", "billing"]);
});
