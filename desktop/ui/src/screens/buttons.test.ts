import { expect, test } from "bun:test";
import { rowActionsFor } from "@/inbox";

const FILES = ["screens/DecisionPane.tsx", "screens/NeedsYouActions.tsx", "screens/TaskActions.tsx", "screens/Inbox.tsx", "screens/Board.tsx", "screens/LiveInbox.tsx", "screens/Detail.tsx", "screens/detail/DetailPage.tsx", "screens/detail/LiveDetail.tsx", "inbox.ts"];
const read = (f: string) => Bun.file(new URL(`../${f}`, import.meta.url)).text();

test("buttons on detail pages, Inbox and Board: natural width, verb-only labels", async () => {
  for (const f of FILES) {
    const src = await read(f);
    expect({ f, hit: src.match(/<Button\b[^>]*className="[^"]*\b(w-full|flex-1|grow)\b/)?.[0] ?? null }).toEqual({ f, hit: null });
    expect({ f, hit: src.match(/<Button\b[^>]*>[^<{]*…\s*<\/Button>/)?.[0] ?? null }).toEqual({ f, hit: null });
    expect({ f, hit: src.match(/(label|confirmLabel|secondary)[:=]\s*"[^"]*…"/)?.[0] ?? null }).toEqual({ f, hit: null });
    for (const bad of ["Cancel task", "Retry review", "Copy command", "Approve and run autonomously", "Reject plan\"", "Open plan<", "Revise…", "Revising…", "Turn off…"]) expect({ f, bad, found: src.includes(bad) }).toEqual({ f, bad, found: false });
  }
});

test("row quick actions are one or two words, no ellipsis", () => {
  for (const k of ["task", "release", "plan", "plan-blocked", "plan-stuck", "config", "effect", "killswitch", "improve"])
    for (const a of rowActionsFor(k)) { expect(a.label).not.toContain("…"); expect(a.label.split(" ").length).toBeLessThanOrEqual(2); }
});
