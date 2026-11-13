// @ts-expect-error Bun text import for CSS
import tokensCss from "../../design/tokens.css" with { type: "text" };
import type { PipelineRow, View } from "./model";

export type TabId = "planning" | "producing" | "verifying" | "releasing" | "released";

export const STATUS_LABELS = {
  awaiting_approval: "needs approval",
  queued: "queued",
  claimed: "building",
  submitted: "checking",
  verified_pass: "passed checks",
  verified_fail: "failed checks",
  blocked_human: "needs you",
  blocked_founder: "needs you",
  blocked: "needs you",
  released: "shipped",
} as const;

const TAB_ORDER: TabId[] = ["planning", "producing", "verifying", "releasing", "released"];

const esc = (s: unknown): string =>
  String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

const fmtDuration = (ms: number | null | undefined): string => {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
};

const fmtAgo = (ts: string): string => {
  const ms = Date.now() - Date.parse(ts);
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const h = Math.floor(min / 60);
  return `${h}h ${min % 60}m ago`;
};

const rowNeedsYou = (row: PipelineRow): boolean => row.state_label.toLowerCase().includes("waiting for you");

export function releaseGateWaiting(gates: Array<{ id: string; waiting: string[] }>): string[] {
  return gates.find((g) => g.id === "human_release")?.waiting ?? gates.find((g) => g.id === "founder_release")?.waiting ?? [];
}

export function defaultTab(view: Pick<View, "pipeline">): TabId {
  for (const tab of TAB_ORDER) {
    const rows = view.pipeline[tab];
    if (rows.some((r) => r.look === "blocked" || r.look === "quiet" || r.look === "slow" || rowNeedsYou(r))) return tab;
  }
  return "producing";
}

export type DeepLinkResult = {
  tab: string | null;
  rowId: string | null;
  drawer: { type: "task" | "plan"; id: string } | null;
  focus: "daemon" | "needs" | null;
  notice: string | null;
};

const staleLink = (): DeepLinkResult => ({ tab: null, rowId: null, drawer: null, focus: null, notice: "This item is no longer waiting." });

export function resolveDeepLink(view: Pick<View, "pipeline">, hash: string): DeepLinkResult {
  if (!hash.startsWith("#")) return staleLink();
  const params = new URLSearchParams(hash.slice(1));
  const raw = params.get("open");
  if (!raw) return staleLink();
  const idx = raw.indexOf(":");
  if (idx <= 0 || idx === raw.length - 1) return staleLink();
  const kind = raw.slice(0, idx);
  let id = "";
  try {
    id = decodeURIComponent(raw.slice(idx + 1));
  } catch {
    return staleLink();
  }

  const hasRow = (tab: TabId, rowId: string): boolean => (view.pipeline[tab] ?? []).some((row) => row.task_id === rowId);
  const findTabForRow = (rowId: string): TabId | null => TAB_ORDER.find((tab) => hasRow(tab, rowId)) ?? null;

  if (kind === "plan") {
    const rowId = `plan:${id}`;
    if (!hasRow("planning", rowId)) return staleLink();
    return { tab: "planning", rowId, drawer: { type: "plan", id }, focus: null, notice: null };
  }
  if (kind === "release") {
    const taskId = id.replace(/-a\d+$/, "");
    if (!hasRow("releasing", taskId)) return staleLink();
    return { tab: "releasing", rowId: taskId, drawer: { type: "task", id: taskId }, focus: null, notice: null };
  }
  if (kind === "blocked") {
    const tab = findTabForRow(id);
    if (!tab) return staleLink();
    return { tab, rowId: id, drawer: { type: "task", id }, focus: null, notice: null };
  }
  if (kind === "paused") return { tab: null, rowId: null, drawer: null, focus: "daemon", notice: null };
  if (kind === "role" || kind === "workflow" || kind === "lesson") return { tab: null, rowId: null, drawer: null, focus: "needs", notice: null };
  return staleLink();
}

function stageBar(status: string): string {
  const lower = status.toLowerCase();
  const done = lower.includes("released") ? 4 : lower.includes("waiting for you") || lower.includes("releasing") ? 3 : lower.includes("checking") ? 2 : lower.includes("building") || lower.includes("failed") ? 1 : 0;
  return `<span class="stagebar" aria-hidden="true">${[0, 1, 2, 3].map((i) => `<i${i < done ? ' class="on"' : ""}></i>`).join("")}</span>`;
}

export function renderRows(stage: TabId, rows: PipelineRow[]): string {
  if (rows.length === 0) return '<div class="empty">Nothing here right now.</div>';
  if (stage === "released") {
    return rows
      .map((row) => {
        const attempts = row.attempts
          .map((a) => `<span class="dot ${a}"></span>`)
          .join("");
        const releasedTime = row.build_ms == null && row.verify_ms == null
          ? "—"
          : `build ${fmtDuration(row.build_ms)} · check ${fmtDuration(row.verify_ms)}`;
        const absolute = new Date(row.since).toLocaleString();
        return `<tr class="row look-${row.look ?? "none"}" data-task-id="${esc(row.task_id)}" tabindex="0">` +
          `<td data-k="Task"><span class="mono">${esc(row.task_id)}</span><div class="sub">PR ${row.pr ? `#${row.pr}` : "—"} <span class="attempts">${attempts}</span></div></td>` +
          `<td data-k="State">${esc(row.state_label)}</td>` +
          `<td data-k="Time">${esc(releasedTime)}</td>` +
          `<td data-k="When" title="${esc(absolute)}">${esc(fmtAgo(row.since))}</td>` +
          `</tr>`;
      })
      .join("");
  }

  return rows
    .map((row) => {
      const roleModel = [row.role, row.model].filter(Boolean).join(" · ");
      const tries = `try ${row.attempt}/${row.max_attempts}`;
      const usual = row.usual_ms === null ? "usual —" : `usual ${fmtDuration(row.usual_ms)}`;
      const ratio = row.usual_ms && row.usual_ms > 0 ? Math.max(1, row.elapsed_ms / row.usual_ms) : null;
      const slowFlag = row.look === "slow" && ratio ? `${ratio.toFixed(1)}× usual` : "";
      const workerFlag = row.look === "blocked"
        ? "Blocked"
        : row.look === "quiet"
          ? `Quiet ${fmtDuration(row.heartbeat_ms)}`
          : slowFlag;

      return `<tr class="row look-${row.look ?? "none"}" data-task-id="${esc(row.task_id)}" tabindex="0">` +
        `<td data-k="Task"><span class="mono">${esc(row.task_id)}</span><div class="sub">${esc(roleModel)} · ${esc(tries)}</div></td>` +
        `<td data-k="Stage">${esc(row.state_label)} ${stageBar(row.state_label)}</td>` +
        `<td data-k="Time vs usual"><div>${esc(fmtDuration(row.elapsed_ms))}</div><div class="sub ${row.look === "slow" ? "warn" : ""}">${esc(usual)}</div></td>` +
        `<td data-k="Worker">${workerFlag ? `<span class="flag">${esc(workerFlag)}</span>` : `<span class="sub">${esc(fmtDuration(row.heartbeat_ms))} ago</span>`}</td>` +
        `<td data-k="Latest" class="mono ellipsis">${esc(row.latest || "—")}</td>` +
        `</tr>`;
    })
    .join("");
}

export function animationDurationMs(animate: boolean, prefersReducedMotion: boolean): number {
  if (!animate) return 0;
  return prefersReducedMotion ? 0 : 900;
}

export function stackedTokenY(baseY: number, index: number, count: number): number {
  return baseY + (index - (count - 1) / 2) * 22;
}

const TOKENS_CSS = tokensCss.trim();

export const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>efk watch</title>
  <style>
    ${TOKENS_CSS}
    * { box-sizing: border-box; }
    html,body { margin:0; background:var(--basalt); color:var(--bone); font-family:var(--sans); }
    body { min-height:100vh; }
    .page { max-width:1400px; margin:0 auto; padding:16px; display:grid; gap:8px; }
    .page > * { min-width:0; }
    .card { background:var(--concrete); border:1px solid var(--hair-2); border-radius:var(--radius); padding:12px; }
    .top { display:flex; justify-content:space-between; gap:8px; align-items:center; }
    .left { display:flex; align-items:center; gap:8px; min-width:0; }
    .right { display:flex; align-items:center; gap:8px; color:var(--bone-2); min-width:0; flex-wrap:wrap; }
    .pill { border:1px solid var(--hair-2); border-radius:999px; padding:2px 8px; font-size:12px; color:var(--bone-2); white-space:nowrap; }
    .pill.run { color:var(--running); border-color:var(--running); }
    .pill.ok { color:var(--ok); border-color:var(--ok); }
    .pill.warn { color:var(--warn); border-color:var(--warn); }
    .pill.bad { color:var(--bad); border-color:var(--bad); }
    .mono { font-family:var(--mono); font-variant-numeric:tabular-nums; }
    .muted { color:var(--bone-2); }
    .error { display:none; border:1px solid var(--bad); background:var(--concrete); color:var(--bone); padding:8px 10px; border-radius:var(--radius); }
    .reconnect { display:none; color:var(--warn); font-size:12px; }
    .needs { display:none; border:1px solid var(--human); background:var(--concrete); border-radius:var(--radius); padding:12px; }
    .needs h2 { margin:0 0 8px; font-size:14px; }
    .needs-item { border-top:1px solid var(--hair-2); padding-top:8px; margin-top:8px; }
    .metrics { display:grid; gap:8px; grid-template-columns:repeat(5,minmax(0,1fr)); }
    .metric h3 { margin:0 0 4px; font-size:12px; color:var(--bone-2); }
    .metric .big { font-size:20px; font-weight:600; }
    .spark { width:100%; height:34px; display:block; margin-top:6px; }
    .tab-strip-wrap { min-width:0; overflow-x:auto; }
    .tab-strip { display:flex; align-items:center; gap:8px; padding-bottom:4px; width:max-content; min-width:100%; }
    .gate { color:var(--human); border:1px dashed var(--human); border-radius:6px; padding:2px 6px; font-size:12px; white-space:nowrap; }
    [role="tab"] { background:transparent; color:var(--bone); border:1px solid var(--hair-2); border-radius:var(--radius); padding:6px 10px; cursor:pointer; white-space:nowrap; }
    [role="tab"][aria-selected="true"] { border-color:var(--running); color:var(--bone); }
    .tab-note { display:block; color:var(--bone-2); font-size:12px; }
    .pipe-tools { display:flex; justify-content:space-between; align-items:center; gap:8px; margin:8px 0; }
    .pipe-tools label { font-size:12px; color:var(--bone-2); }
    table { width:100%; border-collapse:collapse; }
    th,td { padding:8px; border-top:1px solid var(--hair-2); text-align:left; vertical-align:top; }
    th { color:var(--bone-2); font-size:12px; }
    .row { cursor:pointer; outline:none; }
    .row:focus { box-shadow:inset 0 0 0 1px var(--running); }
    .look-quiet td:first-child, .look-slow td:first-child { border-left:4px solid var(--warn); }
    .look-blocked td:first-child { border-left:4px solid var(--bad); }
    .sub { color:var(--bone-2); font-size:12px; }
    .warn { color:var(--warn); }
    .flag { border:1px solid var(--hair-2); border-radius:999px; padding:1px 8px; font-size:12px; }
    .ellipsis { max-width:34ch; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .stagebar { display:inline-grid; grid-auto-flow:column; gap:3px; margin-left:6px; vertical-align:middle; }
    .stagebar i { display:block; width:16px; height:5px; background:var(--hair-2); border-radius:999px; }
    .stagebar i.on { background:var(--running); }
    .empty { color:var(--bone-2); padding:12px 0; }
    .split { display:grid; grid-template-columns:minmax(0,1.5fr) minmax(0,1fr); gap:8px; }
    .activity-filters { display:flex; gap:6px; flex-wrap:wrap; margin-bottom:8px; }
    .activity-filters button { background:transparent; color:var(--bone); border:1px solid var(--hair-2); border-radius:var(--radius); padding:4px 8px; }
    .activity-filters button.on { border-color:var(--running); }
    .activity-day { margin:10px 0 0; color:var(--bone-2); font-size:12px; }
    .activity-row { display:flex; gap:8px; border-top:1px solid var(--hair-2); padding:6px 0; cursor:pointer; }
    .models table td,.models table th { padding:6px; }
    .drawer-backdrop { position:fixed; inset:0; background:color-mix(in srgb, var(--basalt) 65%, transparent); display:none; align-items:flex-end; justify-content:flex-end; }
    .drawer { width:min(760px,100%); height:min(100%,100vh); background:var(--concrete); border-left:1px solid var(--hair-2); padding:12px; overflow:auto; }
    .drawer-head { display:flex; justify-content:space-between; align-items:center; gap:8px; }
    .btn { background:transparent; color:var(--bone); border:1px solid var(--hair-2); border-radius:var(--radius); padding:6px 10px; cursor:pointer; }
    .attempt { border-top:1px solid var(--hair-2); margin-top:10px; padding-top:10px; }
    .chip { border:1px solid var(--hair-2); border-radius:999px; padding:1px 8px; font-size:12px; }
    .chip.pass { color:var(--ok); border-color:var(--ok); }
    .chip.fail { color:var(--bad); border-color:var(--bad); }
    .attempts { display:inline-flex; gap:3px; margin-left:4px; }
    .dot { width:8px; height:8px; border-radius:999px; display:inline-block; background:var(--hair-2); }
    .dot.pass { background:var(--ok); }
    .dot.fail { background:var(--bad); }
    .dot.running { background:var(--running); }
    .replay { display:flex; align-items:center; gap:8px; }
    .replay input { width:220px; }
    @media (max-width:1100px) {
      .metrics { grid-template-columns:repeat(2,minmax(0,1fr)); }
      .split { grid-template-columns:1fr; }
    }
    @media (max-width:760px) {
      .metrics { grid-template-columns:1fr; }
      .top { flex-direction:column; align-items:flex-start; }
      .right { width:100%; }
      table, thead, tbody, tr, td { display:block; width:100%; }
      thead { display:none; }
      tr { border-top:1px solid var(--hair-2); padding:6px 0; }
      td { border:0; padding:4px 0; }
      td::before { content:attr(data-k); display:block; color:var(--bone-2); font-size:12px; margin-bottom:2px; }
    }
    @media (prefers-reduced-motion: reduce) {
      * { animation:none !important; transition:none !important; }
    }
  </style>
</head>
<body>
  <div class="page">
    <header class="card top">
      <div class="left">
        <strong id="factory">efk</strong>
        <span id="health" class="pill">Idle</span>
        <span id="mode" class="pill run">Live</span>
        <span id="fresh" class="muted mono">Last event never</span>
        <span id="daemon-status" class="muted mono">Daemon off</span>
      </div>
      <div class="right">
        <span id="counts" class="mono"></span>
        <span id="reconnect" class="reconnect">Reconnecting…</span>
        <div class="replay">
          <input id="scrub" type="range" min="1" max="1" value="1" aria-label="Replay position" />
          <button id="go-live" class="btn">Go live</button>
        </div>
      </div>
    </header>

    <div id="err" class="error" role="alert"></div>

    <section id="needs" class="needs" aria-live="polite">
      <h2>Needs you</h2>
      <div id="needs-list"></div>
    </section>

    <section class="metrics" id="metrics">
      <article class="card metric" aria-describedby="m-shipped-help">
        <h3>Shipped</h3>
        <div id="m-shipped" class="big mono">0</div>
        <div id="m-shipped-sub" class="sub"></div>
        <svg id="m-shipped-spark" class="spark" viewBox="0 0 140 34" role="img" aria-label="Shipped in the last 14 days"></svg>
        <p id="m-shipped-help" class="sub">How computed: released tasks grouped by day over the latest 14 days.</p>
      </article>
      <article class="card metric" aria-describedby="m-fp-help">
        <h3>First-pass rate</h3>
        <div id="m-fp" class="big mono">—</div>
        <div id="m-fp-bar" class="sub"></div>
        <p id="m-fp-help" class="sub">How computed: tasks whose first verify verdict passed divided by tasks with verify verdicts.</p>
      </article>
      <article class="card metric" aria-describedby="m-build-help">
        <h3>Median build</h3>
        <div id="m-build" class="big mono">—</div>
        <p id="m-build-help" class="sub">How computed: median claimed&rarr;submitted duration for attempts with both timestamps.</p>
      </article>
      <article class="card metric" aria-describedby="m-check-help">
        <h3>Median check</h3>
        <div id="m-check" class="big mono">—</div>
        <p id="m-check-help" class="sub">How computed: median submitted&rarr;verified duration for attempts with both timestamps.</p>
      </article>
      <article class="card metric" aria-describedby="m-fail-help">
        <h3>Top failing checks</h3>
        <div id="m-fail" class="mono">—</div>
        <p id="m-fail-help" class="sub">How computed: non-zero L1 and non-one L2 verdict rows counted across runs.</p>
      </article>
    </section>

    <section class="card" id="pipeline">
      <div class="tab-strip-wrap">
        <div id="pipeline-tablist" class="tab-strip" role="tablist" aria-label="Pipeline stages">
          <button role="tab" id="tab-planning" aria-selected="false" aria-controls="panel-planning" tabindex="-1" data-tab="planning">Planning <span class="tab-note" id="count-planning">0</span></button>
          <span class="gate">you approve</span>
          <button role="tab" id="tab-producing" aria-selected="false" aria-controls="panel-producing" tabindex="-1" data-tab="producing">Producing <span class="tab-note" id="count-producing">0</span></button>
          <button role="tab" id="tab-verifying" aria-selected="false" aria-controls="panel-verifying" tabindex="-1" data-tab="verifying">Verifying <span class="tab-note" id="count-verifying">0</span></button>
          <span class="gate">you release</span>
          <button role="tab" id="tab-releasing" aria-selected="false" aria-controls="panel-releasing" tabindex="-1" data-tab="releasing">Releasing <span class="tab-note" id="count-releasing">0</span></button>
          <button role="tab" id="tab-released" aria-selected="false" aria-controls="panel-released" tabindex="-1" data-tab="released">Released <span class="tab-note" id="count-released">0</span></button>
        </div>
      </div>
      <div class="pipe-tools">
        <label><input id="look-only" type="checkbox" /> Need a look only</label>
      </div>
      <section id="panel-planning" role="tabpanel" aria-labelledby="tab-planning" hidden></section>
      <section id="panel-producing" role="tabpanel" aria-labelledby="tab-producing" hidden></section>
      <section id="panel-verifying" role="tabpanel" aria-labelledby="tab-verifying" hidden></section>
      <section id="panel-releasing" role="tabpanel" aria-labelledby="tab-releasing" hidden></section>
      <section id="panel-released" role="tabpanel" aria-labelledby="tab-released" hidden></section>
    </section>

    <section class="split">
      <article class="card" id="activity-card">
        <h2>Activity</h2>
        <div class="activity-filters" role="group" aria-label="Activity filter">
          <button class="on" data-filter="all">All</button>
          <button data-filter="fail">Failures</button>
          <button data-filter="release">Releases</button>
          <button data-filter="approval">Approvals</button>
        </div>
        <div id="activity"></div>
      </article>
      <article class="card models" id="models-card">
        <h2>Models</h2>
        <div id="models"></div>
      </article>
    </section>
  </div>

  <div id="drawer-backdrop" class="drawer-backdrop">
    <aside id="drawer" class="drawer" role="dialog" aria-modal="true" aria-labelledby="drawer-title" tabindex="-1">
      <div class="drawer-head">
        <h2 id="drawer-title">Task details</h2>
        <button id="drawer-close" class="btn">Close</button>
      </div>
      <div id="drawer-body"></div>
    </aside>
  </div>

<script>
(function () {
  var LABELS = ${JSON.stringify(STATUS_LABELS)};
  var TABS = ["planning", "producing", "verifying", "releasing", "released"];
  var state = { view: null, live: true, selected: null, filter: "all", lookOnly: false, reconnecting: false };
  var es = null;
  var lastFocus = null;

  function byId(id) { return document.getElementById(id); }
  function esc(s) { return String(s).replace(/[&<>\"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] || c; }); }
  function fmtMs(ms) {
    if (ms === null || ms === undefined || !isFinite(ms)) return "—";
    var sec = Math.max(0, Math.floor(ms / 1000));
    if (sec < 60) return sec + "s";
    var min = Math.floor(sec / 60);
    return min + "m " + (sec % 60) + "s";
  }
  function fmtAgo(ts) {
    if (!ts) return "never";
    var ms = Date.now() - Date.parse(ts);
    var sec = Math.max(0, Math.floor(ms / 1000));
    if (sec < 60) return sec + "s ago";
    var min = Math.floor(sec / 60);
    if (min < 60) return min + "m ago";
    var h = Math.floor(min / 60);
    return h + "h " + (min % 60) + "m ago";
  }

  function tabNote(tab, rows) {
    if (tab === "released") {
      var today = new Date().toDateString();
      var todayCount = rows.filter(function (r) { return new Date(r.since).toDateString() === today; }).length;
      return "+" + todayCount + " today";
    }
    var look = rows.filter(function (r) { return r.look; }).length;
    var waits = rows.filter(function (r) { return String(r.state_label || "").toLowerCase().indexOf("waiting for you") >= 0; }).length;
    if (look > 0) return look + " need a look";
    if (waits > 0) return waits + " waits for you";
    return rows.length + " active";
  }

  function chooseDefault(view) {
    for (var i = 0; i < TABS.length; i++) {
      var tab = TABS[i];
      var rows = view.pipeline[tab] || [];
      for (var j = 0; j < rows.length; j++) {
        var row = rows[j];
        var waiting = String(row.state_label || "").toLowerCase().indexOf("waiting for you") >= 0;
        if (row.look === "blocked" || row.look === "quiet" || row.look === "slow" || waiting) return tab;
      }
    }
    return "producing";
  }

  function renderBanner(view) {
    var box = byId("needs");
    var list = byId("needs-list");
    if (!view.needs_you || view.needs_you.length === 0) {
      box.style.display = "none";
      list.innerHTML = "";
      return;
    }
    box.style.display = "block";
    list.innerHTML = view.needs_you.map(function (n, i) {
      return "<div class=\"needs-item\">" +
        "<div><strong>" + esc(n.title || "Needs you") + "</strong></div>" +
        "<div class=\"sub\">" + esc(n.reason || "") + "</div>" +
        "<div class=\"sub\">Waiting " + esc(fmtMs(n.waited_ms)) + "</div>" +
        "<div><code class=\"mono\">" + esc(n.command || "") + "</code> <button class=\"btn\" data-copy=\"" + i + "\">Copy</button></div>" +
      "</div>";
    }).join("");
    list.querySelectorAll("button[data-copy]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var idx = Number(btn.getAttribute("data-copy"));
        var item = view.needs_you[idx];
        if (!item) return;
        navigator.clipboard.writeText(String(item.command || "")).catch(function () {});
      });
    });
  }

  function renderMetrics(view) {
    byId("m-shipped").textContent = String(view.metrics.shipped_total || 0);
    byId("m-shipped-sub").textContent = (view.metrics.shipped_7d || 0) + " in the last 7 days";
    var pts = view.metrics.shipped_per_day || [];
    var max = pts.reduce(function (m, n) { return Math.max(m, n); }, 1);
    var path = "";
    for (var i = 0; i < pts.length; i++) {
      var x = pts.length <= 1 ? 0 : (i * 136) / (pts.length - 1);
      var y = 30 - ((pts[i] || 0) / max) * 26;
      path += (i === 0 ? "M" : " L") + x.toFixed(1) + " " + y.toFixed(1);
    }
    byId("m-shipped-spark").innerHTML = "<path d=\"" + path + "\" stroke=\"var(--running)\" fill=\"none\" stroke-width=\"2\"></path>";

    var fp = view.metrics.first_pass_rate;
    byId("m-fp").textContent = fp == null ? "—" : Math.round(fp * 100) + "%";
    byId("m-fp-bar").innerHTML = "<span class=\"stagebar\"><i class=\"on\" style=\"width:" + (fp == null ? 0 : Math.round(fp * 64)) + "px\"></i></span>";

    byId("m-build").textContent = fmtMs(view.metrics.median_build_ms);
    byId("m-check").textContent = fmtMs(view.metrics.median_verify_ms);

    var fails = view.metrics.top_failing_checks || [];
    byId("m-fail").innerHTML = fails.length ? fails.map(function (f) { return "<div>" + esc(f.id) + " · " + esc(f.count) + "</div>"; }).join("") : "—";
  }

  function stageBar(status) {
    var lower = String(status || "").toLowerCase();
    var done = lower.indexOf("released") >= 0 ? 4 : (lower.indexOf("waiting for you") >= 0 || lower.indexOf("releasing") >= 0 ? 3 : (lower.indexOf("checking") >= 0 ? 2 : (lower.indexOf("building") >= 0 || lower.indexOf("failed") >= 0 ? 1 : 0)));
    return "<span class=\"stagebar\">" + [0,1,2,3].map(function (i) { return "<i" + (i < done ? " class=\"on\"" : "") + "></i>"; }).join("") + "</span>";
  }

  function renderRows(tab, rows) {
    if (!rows.length) return "<div class=\"empty\">Nothing here right now.</div>";
    if (tab === "released") {
      var firstTen = rows.slice(0, 10);
      var rest = rows.slice(10);
      var body = firstTen.map(function (row) {
        var dots = (row.attempts || []).map(function (a) { return "<span class=\"dot " + esc(a) + "\"></span>"; }).join("");
        var releasedTime = row.build_ms == null && row.verify_ms == null
          ? "—"
          : "build " + fmtMs(row.build_ms) + " · check " + fmtMs(row.verify_ms);
        var absolute = new Date(row.since).toLocaleString();
        return "<tr class=\"row look-" + esc(row.look || "none") + "\" data-task-id=\"" + esc(row.task_id) + "\" tabindex=\"0\">" +
          "<td data-k=\"Task\"><span class=\"mono\">" + esc(row.task_id) + "</span><div class=\"sub\">PR " + (row.pr ? "#" + row.pr : "—") + " <span class=\"attempts\">" + dots + "</span></div></td>" +
          "<td data-k=\"State\">" + esc(row.state_label) + "</td>" +
          "<td data-k=\"Time\">" + esc(releasedTime) + "</td>" +
          "<td data-k=\"When\" title=\"" + esc(absolute) + "\">" + esc(fmtAgo(row.since)) + "</td>" +
        "</tr>";
      }).join("");
      var more = rest.length ? "<button id=\"show-all-released\" class=\"btn\">Show all (" + rest.length + ")</button><div id=\"released-more\" hidden>" + renderRows("released", rest) + "</div>" : "";
      return "<table><thead><tr><th>Task</th><th>State</th><th>Time</th><th>When</th></tr></thead><tbody>" + body + "</tbody></table>" + more;
    }

    var bodyRows = rows.map(function (row) {
      var tries = "try " + row.attempt + "/" + row.max_attempts;
      var roleModel = [row.role, row.model].filter(Boolean).join(" · ");
      var usual = row.usual_ms == null ? "usual —" : "usual " + fmtMs(row.usual_ms);
      var ratio = row.usual_ms && row.usual_ms > 0 ? Math.max(1, row.elapsed_ms / row.usual_ms) : null;
      var workerFlag = "";
      if (row.look === "blocked") workerFlag = "Blocked";
      else if (row.look === "quiet") workerFlag = "Quiet " + fmtMs(row.heartbeat_ms);
      else if (row.look === "slow" && ratio) workerFlag = ratio.toFixed(1) + "× usual";
      return "<tr class=\"row look-" + esc(row.look || "none") + "\" data-task-id=\"" + esc(row.task_id) + "\" tabindex=\"0\">" +
        "<td data-k=\"Task\"><span class=\"mono\">" + esc(row.task_id) + "</span><div class=\"sub\">" + esc(roleModel) + " · " + esc(tries) + "</div></td>" +
        "<td data-k=\"Stage\">" + esc(row.state_label) + " " + stageBar(row.state_label) + "</td>" +
        "<td data-k=\"Time vs usual\">" + esc(fmtMs(row.elapsed_ms)) + "<div class=\"sub " + (row.look === "slow" ? "warn" : "") + "\">" + esc(usual) + "</div></td>" +
        "<td data-k=\"Worker\">" + (workerFlag ? "<span class=\"flag\">" + esc(workerFlag) + "</span>" : "<span class=\"sub\">" + esc(fmtAgo(row.since)) + "</span>") + "</td>" +
        "<td data-k=\"Latest\" class=\"mono ellipsis\">" + esc(row.latest || "") + "</td>" +
      "</tr>";
    }).join("");

    if (tab === "planning" || tab === "releasing") {
      return "<table><thead><tr><th>Task</th><th>State</th><th>Waiting</th><th>Latest</th></tr></thead><tbody>" + bodyRows + "</tbody></table>";
    }
    return "<table><thead><tr><th>Task</th><th>Stage</th><th>Time vs usual</th><th>Worker</th><th>Latest</th></tr></thead><tbody>" + bodyRows + "</tbody></table>";
  }

  function renderPipeline(view) {
    TABS.forEach(function (tab) {
      var rows = view.pipeline[tab] || [];
      byId("count-" + tab).textContent = rows.length + " · " + tabNote(tab, rows);
    });

    var selected = state.selected || chooseDefault(view);
    if (TABS.indexOf(selected) === -1) selected = "producing";
    state.selected = selected;

    TABS.forEach(function (tab) {
      var btn = byId("tab-" + tab);
      var panel = byId("panel-" + tab);
      var selectedTab = tab === selected;
      btn.setAttribute("aria-selected", selectedTab ? "true" : "false");
      btn.setAttribute("tabindex", selectedTab ? "0" : "-1");
      panel.hidden = !selectedTab;

      var rows = (view.pipeline[tab] || []).slice();
      if (state.lookOnly) rows = rows.filter(function (r) { return !!r.look; });
      panel.innerHTML = renderRows(tab, rows);
    });

    var showAll = byId("show-all-released");
    if (showAll) {
      showAll.addEventListener("click", function () {
        var more = byId("released-more");
        if (!more) return;
        more.hidden = !more.hidden;
        showAll.textContent = more.hidden ? "Show all" : "Show less";
      });
    }

    document.querySelectorAll("[data-task-id]").forEach(function (row) {
      row.addEventListener("click", function () {
        openDrawer(row.getAttribute("data-task-id"));
      });
      row.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter") openDrawer(row.getAttribute("data-task-id"));
      });
    });
  }

  function renderActivity(view) {
    var root = byId("activity");
    var rows = (view.timeline || []).slice();
    rows = rows.filter(function (r) {
      if (state.filter === "all") return true;
      if (state.filter === "fail") return r.event === "verified_fail" || r.event === "blocked" || r.event === "blocked_founder" || r.event === "blocked_human";
      if (state.filter === "release") return r.event === "released";
      if (state.filter === "approval") return r.event === "plan_approved" || r.event === "blocked_founder" || r.event === "blocked_human";
      return true;
    });

    var out = [];
    var day = "";
    rows.forEach(function (r) {
      var d = new Date(r.ts).toDateString();
      if (d !== day) {
        day = d;
        out.push("<div class=\"activity-day\">" + esc(day) + "</div>");
      }
      out.push("<div class=\"activity-row\" tabindex=\"0\" data-task-id=\"" + esc(r.task_id || "") + "\">" +
        "<span class=\"mono\">#" + esc(r.seq) + "</span><span>" + esc(r.label) + "</span><span class=\"sub\">" + esc(fmtAgo(r.ts)) + "</span>" +
      "</div>");
    });
    root.innerHTML = out.join("") || "<div class=\"empty\">No plans yet — add one with efk plan add</div>";

    root.querySelectorAll("[data-task-id]").forEach(function (el) {
      var id = el.getAttribute("data-task-id");
      if (!id) return;
      el.addEventListener("click", function () { openDrawer(id); });
      el.addEventListener("keydown", function (ev) { if (ev.key === "Enter") openDrawer(id); });
    });
  }

  function renderModels(view) {
    var rows = view.models || [];
    if (!rows.length) {
      byId("models").innerHTML = "<div class=\"empty\">Nothing here right now.</div>";
      return;
    }
    byId("models").innerHTML = "<table><thead><tr><th>Role</th><th>Model</th><th>Attempts</th><th>Pass</th><th>Fail</th><th>Median</th></tr></thead><tbody>" + rows.map(function (m) {
      return "<tr><td>" + esc(m.role) + "</td><td>" + esc(m.model || "manual") + "</td><td class=\"mono\">" + esc(m.attempts) + "</td><td class=\"mono\">" + esc(m.pass) + "</td><td class=\"mono\">" + esc(m.fail) + "</td><td class=\"mono\">" + esc(fmtMs(m.median_ms)) + "</td></tr>";
    }).join("") + "</tbody></table>";
  }

  function render(view) {
    state.view = view;
    byId("factory").textContent = view.factory || "efk";
    byId("mode").textContent = state.live ? "Live" : "Replay";
    byId("mode").className = "pill run";
    var health = view.health === "needs_you" ? "Needs you" : (view.health === "running" ? "Running" : "Idle");
    byId("health").textContent = health;
    byId("health").className = "pill " + (view.health === "needs_you" ? "bad" : (view.health === "running" ? "warn" : "ok"));
    byId("fresh").textContent = "Last event " + fmtAgo(view.last_event_ts);
    if (view.daemon) {
      var daemonText = "Daemon off";
      if (view.daemon.running) daemonText = "Daemon running (tick " + fmtAgo(view.daemon.last_tick_at) + ")";
      else if (view.daemon.last_tick_at) daemonText = "Daemon stopped (last tick " + fmtAgo(view.daemon.last_tick_at) + ")";

      if (view.daemon.paused && view.daemon.paused.reason === "BUDGET_EXCEEDED") {
        daemonText += " · Paused: budget reached";
      } else if (view.daemon.paused && Array.isArray(view.daemon.paused.roles) && view.daemon.paused.roles.length > 0) {
        daemonText += " · Paused: " + view.daemon.paused.roles.map(function (r) { return r.id; }).join(", ");
      }
      byId("daemon-status").textContent = daemonText;
    } else {
      byId("daemon-status").textContent = "Daemon off";
    }
    byId("counts").textContent = view.counts.planning + " planning · " + view.counts.producing + " producing · " + view.counts.verifying + " verifying · " + view.counts.releasing + " releasing · " + view.counts.released + " released";

    var scrub = byId("scrub");
    scrub.max = String(Math.max(1, view.seq || 1));
    if (state.live) scrub.value = String(Math.max(1, view.seq || 1));

    renderBanner(view);
    renderMetrics(view);
    renderPipeline(view);
    renderActivity(view);
    renderModels(view);
    applyDeepLink(view);

    if ((view.seq || 0) === 0) {
      byId("activity").innerHTML = "<div class=\"empty\">No plans yet — add one with efk plan add</div>";
    }
  }

  function setError(message) {
    var box = byId("err");
    box.textContent = message || "";
    box.style.display = message ? "block" : "none";
  }

  function connect() {
    if (es) es.close();
    state.reconnecting = false;
    byId("reconnect").style.display = "none";
    es = new EventSource("/api/stream");

    es.addEventListener("view", function (ev) {
      var view = JSON.parse(ev.data);
      if (!state.live) {
        byId("scrub").max = String(Math.max(1, view.seq || 1));
        return;
      }
      setError("");
      render(view);
    });

    es.addEventListener("error", function (ev) {
      var msg = "Event log unreadable";
      if (ev && ev.data) {
        try {
          var data = JSON.parse(ev.data);
          if (data && data.message) msg = "Event log unreadable: " + data.message;
        } catch (_ignore) {
          msg = "Event log unreadable: unknown error";
        }
      }
      setError(msg);
      state.reconnecting = true;
      byId("reconnect").style.display = "inline";
      setTimeout(function () { if (state.reconnecting) connect(); }, 1000);
    });
  }

  function closeDrawer() {
    byId("drawer-backdrop").style.display = "none";
    if (lastFocus && typeof lastFocus.focus === "function") lastFocus.focus();
  }

  function trapFocus(ev) {
    if (ev.key !== "Tab") return;
    var drawer = byId("drawer");
    var items = drawer.querySelectorAll("button,[href],input,select,textarea,[tabindex]:not([tabindex='-1'])");
    if (!items.length) return;
    var first = items[0];
    var last = items[items.length - 1];
    if (ev.shiftKey && document.activeElement === first) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && document.activeElement === last) {
      ev.preventDefault();
      first.focus();
    }
  }

  function openDrawer(taskId) {
    if (!taskId) return;
    lastFocus = document.activeElement;
    var backdrop = byId("drawer-backdrop");
    var body = byId("drawer-body");
    byId("drawer-title").textContent = "Task " + taskId;
    body.innerHTML = "<p class=\"sub\">Loading…</p>";
    backdrop.style.display = "flex";
    byId("drawer").focus();

    var seq = state.live ? "" : ("?seq=" + encodeURIComponent(byId("scrub").value));
    fetch("/api/task/" + encodeURIComponent(taskId) + seq).then(function (r) {
      if (!r.ok) throw new Error("not found");
      return r.json();
    }).then(function (data) {
      var html = [];
      if (typeof data.pr === "number") {
        if (data.pr_url) html.push("<div>PR <a class=\"mono\" href=\"" + esc(data.pr_url) + "\" target=\"_blank\" rel=\"noreferrer\">#" + esc(data.pr) + "</a></div>");
        else html.push("<div>PR <span class=\"mono\">#" + esc(data.pr) + "</span></div>");
      }
      (data.attempts || []).slice().reverse().forEach(function (a) {
        var chip = a.pass === true ? "<span class=\"chip pass\">Passed</span>" : (a.pass === false ? "<span class=\"chip fail\">Failed</span>" : "<span class=\"chip\">Unknown</span>");
        var l2 = Array.isArray(a.l2) && a.l2.length
          ? "<ul>" + a.l2.map(function (row) { return "<li class=\"mono\">" + esc(row.id) + " · " + esc(row.score) + " · " + esc(row.citation || "") + "</li>"; }).join("") + "</ul>"
          : "<div class=\"sub\">not run (L1 failed)</div>";
        var unread = a.unreadable_files && a.unreadable_files.length
          ? a.unreadable_files.map(function (f) { return "<div class=\"sub\">Couldn't read " + esc(f) + "</div>"; }).join("")
          : (a.unreadable ? "<div class=\"sub\">Couldn't read verdict.json</div>" : "");
        html.push("<section class=\"attempt\"><div><strong class=\"mono\">" + esc(a.run_id) + "</strong> " + chip + "</div>" +
          "<div class=\"sub\">model " + esc(a.model || "—") + " · build " + esc(fmtMs(a.build_ms)) + " · check " + esc(fmtMs(a.verify_ms)) + "</div>" +
          "<h4>L1</h4>" + (Array.isArray(a.l1) && a.l1.length ? "<ul>" + a.l1.map(function (row) { return "<li class=\"mono\">" + esc(row.id) + " · exit " + esc(row.code) + " · timed out " + esc(!!row.timedOut) + "</li>"; }).join("") + "</ul>" : "<div class=\"sub\">No rows</div>") +
          "<h4>L2</h4>" + l2 + unread + "</section>");
      });
      if (data.progress_unreadable) html.push("<div class=\"sub\">Couldn't read progress.md</div>");
      if (Array.isArray(data.progress_tail) && data.progress_tail.length) {
        html.push("<h4>Builder notes</h4><pre class=\"mono\">" + esc(data.progress_tail.join("\n")) + "</pre>");
      }
      body.innerHTML = html.join("") || "<div class=\"sub\">No details.</div>";
    }).catch(function () {
      body.innerHTML = "<div class=\"sub\">Could not load task details.</div>";
    });
  }

  function openPlanDrawer(planId) {
    if (!planId) return;
    lastFocus = document.activeElement;
    var backdrop = byId("drawer-backdrop");
    var body = byId("drawer-body");
    byId("drawer-title").textContent = "Plan " + planId;
    body.innerHTML = "<p class=\"sub\">Loading…</p>";
    backdrop.style.display = "flex";
    byId("drawer").focus();

    fetch("/api/plan/" + encodeURIComponent(planId)).then(function (r) {
      if (!r.ok) throw new Error("not found");
      return r.json();
    }).then(function (data) {
      if (!data.review) {
        body.innerHTML = "<div class=\"sub\">No review yet.</div>";
        return;
      }
      var rows = (data.review.findings || []).map(function (f) {
        return "<li class=\"mono\">" + esc(f.id) + " · " + esc(f.severity) + " · " + esc(f.text) + "</li>";
      }).join("");
      body.innerHTML = "<div><strong>Verdict</strong>: <span class=\"mono\">" + esc(data.review.verdict) + "</span></div>" +
        "<div><strong>Reviewer</strong>: <span class=\"mono\">" + esc(data.review.reviewer || "(unknown)") + "</span></div>" +
        (rows ? "<h4>Findings</h4><ul>" + rows + "</ul>" : "<div class=\"sub\">No review findings.</div>");
    }).catch(function () {
      body.innerHTML = "<div class=\"sub\">Could not load plan details.</div>";
    });
  }

  TABS.forEach(function (tab) {
    byId("tab-" + tab).addEventListener("click", function () {
      state.selected = tab;
      if (state.view) renderPipeline(state.view);
    });
  });

  byId("pipeline-tablist").addEventListener("keydown", function (ev) {
    var idx = TABS.indexOf(state.selected || "producing");
    if (idx < 0) idx = 1;
    if (ev.key !== "ArrowRight" && ev.key !== "ArrowLeft") return;
    ev.preventDefault();
    var next = ev.key === "ArrowRight" ? (idx + 1) % TABS.length : (idx - 1 + TABS.length) % TABS.length;
    state.selected = TABS[next];
    if (state.view) renderPipeline(state.view);
    byId("tab-" + state.selected).focus();
  });

  byId("look-only").addEventListener("change", function (ev) {
    state.lookOnly = !!ev.target.checked;
    if (state.view) renderPipeline(state.view);
  });

  byId("go-live").addEventListener("click", function () {
    state.live = true;
    byId("mode").textContent = "Live";
    if (state.view) render(state.view);
  });

  byId("scrub").addEventListener("input", function (ev) {
    state.live = false;
    byId("mode").textContent = "Replay";
    fetch("/api/view?seq=" + encodeURIComponent(ev.target.value)).then(function (r) { return r.json(); }).then(function (view) {
      setError("");
      render(view);
    }).catch(function () {
      setError("Unable to load replay frame");
    });
  });

  document.querySelectorAll(".activity-filters button").forEach(function (btn) {
    btn.addEventListener("click", function () {
      document.querySelectorAll(".activity-filters button").forEach(function (b) { b.classList.remove("on"); });
      btn.classList.add("on");
      state.filter = btn.getAttribute("data-filter") || "all";
      if (state.view) renderActivity(state.view);
    });
  });

  var appliedHash = {};
  function findRow(taskId) {
    var rows = document.querySelectorAll(".row[data-task-id]");
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].getAttribute("data-task-id") === taskId) return rows[i];
    }
    return null;
  }
  function resolveHash(view, hash) {
    if (!hash || hash.indexOf("#open=") !== 0) return { tab: null, rowId: null, drawer: null, focus: null, notice: "This item is no longer waiting." };
    var raw = hash.slice("#open=".length);
    var sep = raw.indexOf(":");
    if (sep <= 0 || sep === raw.length - 1) return { tab: null, rowId: null, drawer: null, focus: null, notice: "This item is no longer waiting." };
    var kind = raw.slice(0, sep);
    var id = "";
    try { id = decodeURIComponent(raw.slice(sep + 1)); } catch (_ignore) { return { tab: null, rowId: null, drawer: null, focus: null, notice: "This item is no longer waiting." }; }

    var inTab = function (tab, rowId) {
      var rows = ((view.pipeline || {})[tab]) || [];
      return rows.some(function (r) { return r.task_id === rowId; });
    };
    var tabFor = function (rowId) {
      for (var i = 0; i < TABS.length; i++) if (inTab(TABS[i], rowId)) return TABS[i];
      return null;
    };

    if (kind === "plan") {
      var planRow = "plan:" + id;
      if (!inTab("planning", planRow)) return { tab: null, rowId: null, drawer: null, focus: null, notice: "This item is no longer waiting." };
      return { tab: "planning", rowId: planRow, drawer: { type: "plan", id: id }, focus: null, notice: null };
    }
    if (kind === "release") {
      var taskId = id.replace(/-a\d+$/, "");
      if (!inTab("releasing", taskId)) return { tab: null, rowId: null, drawer: null, focus: null, notice: "This item is no longer waiting." };
      return { tab: "releasing", rowId: taskId, drawer: { type: "task", id: taskId }, focus: null, notice: null };
    }
    if (kind === "blocked") {
      var tab = tabFor(id);
      if (!tab) return { tab: null, rowId: null, drawer: null, focus: null, notice: "This item is no longer waiting." };
      return { tab: tab, rowId: id, drawer: { type: "task", id: id }, focus: null, notice: null };
    }
    if (kind === "paused") return { tab: null, rowId: null, drawer: null, focus: "daemon", notice: null };
    if (kind === "role" || kind === "workflow" || kind === "lesson") return { tab: null, rowId: null, drawer: null, focus: "needs", notice: null };
    return { tab: null, rowId: null, drawer: null, focus: null, notice: "This item is no longer waiting." };
  }
  function applyDeepLink(view) {
    var hash = window.location.hash || "";
    if (!hash || appliedHash[hash]) return;
    appliedHash[hash] = true;
    var result = resolveHash(view, hash);
    if (result.notice) setError(result.notice);
    if (result.tab) {
      state.selected = result.tab;
      renderPipeline(view);
    }
    if (result.rowId) {
      var row = findRow(result.rowId);
      if (row && typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "center" });
      if (row) row.focus();
    }
    if (result.drawer && result.drawer.type === "task") openDrawer(result.drawer.id);
    if (result.drawer && result.drawer.type === "plan") openPlanDrawer(result.drawer.id);
    if (result.focus === "daemon") byId("daemon-status").scrollIntoView({ block: "center" });
    if (result.focus === "needs") byId("needs").scrollIntoView({ block: "center" });
    history.replaceState(null, "", window.location.pathname + window.location.search);
  }

  byId("drawer-close").addEventListener("click", closeDrawer);
  byId("drawer-backdrop").addEventListener("click", function (ev) {
    if (ev.target === byId("drawer-backdrop")) closeDrawer();
  });

  window.addEventListener("hashchange", function () {
    if (state.view) applyDeepLink(state.view);
  });

  window.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape") closeDrawer();
    if (byId("drawer-backdrop").style.display === "flex") trapFocus(ev);
    if (ev.key === "ArrowLeft") {
      var scrub = byId("scrub");
      var v = Math.max(1, Number(scrub.value) - 1);
      scrub.value = String(v);
      scrub.dispatchEvent(new Event("input"));
    }
    if (ev.key === "ArrowRight") {
      var scrub2 = byId("scrub");
      var vmax = Number(scrub2.max) || 1;
      var v2 = Math.min(vmax, Number(scrub2.value) + 1);
      scrub2.value = String(v2);
      scrub2.dispatchEvent(new Event("input"));
    }
  });

  byId("factory").textContent = "efk";
  byId("m-fail").textContent = [LABELS.awaiting_approval, LABELS.queued, LABELS.claimed, LABELS.submitted, LABELS.verified_pass, LABELS.verified_fail, LABELS.blocked, LABELS.released].join(" · ");
  connect();
})();
</script>
</body>
</html>
`;
