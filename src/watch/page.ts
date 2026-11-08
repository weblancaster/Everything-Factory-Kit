import type { PipelineRow, RowLook, View } from "./model";

export const STATUS_LABELS = {
  awaiting_approval: "needs approval",
  queued: "queued",
  claimed: "building",
  submitted: "checking",
  verified_pass: "passed checks",
  verified_fail: "failed checks",
  blocked_founder: "needs you",
  blocked: "needs you",
  released: "shipped",
} as const;

export type PipelineTab = "planning" | "producing" | "verifying" | "releasing" | "released";

const TAB_ORDER: PipelineTab[] = ["planning", "producing", "verifying", "releasing", "released"];

function hasWaitForYou(row: PipelineRow): boolean {
  return row.state_label.toLowerCase().includes("waiting for you");
}

function hasLook(row: PipelineRow): boolean {
  return row.look === "blocked" || row.look === "quiet" || row.look === "slow";
}

export function defaultTab(view: Pick<View, "pipeline">): PipelineTab {
  for (const tab of TAB_ORDER) {
    const rows = view.pipeline[tab];
    if (rows.some((row) => hasLook(row) || hasWaitForYou(row))) return tab;
  }
  return "producing";
}

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
}

function fmtMs(ms: number | null): string {
  if (ms === null) return "—";
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}m ${r}s`;
}

function stageProgress(stateLabel: string): number {
  const low = stateLabel.toLowerCase();
  if (low.includes("released")) return 4;
  if (low.includes("waiting for you") || low.includes("releasing")) return 4;
  if (low.includes("checking") || low.includes("failed checks")) return 3;
  if (low.includes("building") || low.includes("blocked")) return 2;
  return 1;
}

function lookClass(look: RowLook): string {
  if (look === "blocked") return "row-look-blocked";
  if (look === "quiet" || look === "slow") return "row-look-warn";
  return "";
}

function lookText(row: PipelineRow): string {
  if (row.look === "blocked") return "Blocked";
  if (row.look === "quiet") return `Quiet ${fmtMs(row.heartbeat_ms)} ago`;
  if (row.look === "slow" && row.usual_ms) return `${Math.max(2, Math.floor(row.elapsed_ms / row.usual_ms))}× usual`;
  return row.heartbeat_ms === null ? "—" : `${fmtMs(row.heartbeat_ms)} ago`;
}

export function renderRows(stage: PipelineTab, rows: PipelineRow[]): string {
  if (rows.length === 0) return '<div class="empty-tab">Nothing here right now.</div>';

  if (stage === "released") {
    return rows
      .map((row, i) => {
        const dots = row.attempts.map((a) => `<span class="dot ${a}"></span>`).join("");
        return `<button class="prow ${lookClass(row.look)}" data-task="${esc(row.task_id)}" data-stage="released" role="row" tabindex="0"><span class="cell" data-label="Task"><span class="mono">${esc(row.task_id)}</span><span class="sub">PR #${row.pr ?? "—"} <span class="dots">${dots}</span></span></span><span class="cell" data-label="State">${esc(row.state_label)}</span><span class="cell" data-label="Time">${fmtMs(row.elapsed_ms)} · check ${fmtMs(row.usual_ms)}</span><span class="cell" data-label="When">${i === 0 ? "latest" : ""}</span></button>`;
      })
      .join("");
  }

  if (stage === "planning" || stage === "releasing") {
    return rows
      .map((row) => {
        const wait = hasWaitForYou(row)
          ? `<button class="copy" data-copy="${esc(row.latest)}" aria-label="Copy command">Copy</button>`
          : "";
        return `<button class="prow ${lookClass(row.look)}" data-task="${esc(row.task_id)}" data-stage="${stage}" role="row" tabindex="0"><span class="cell" data-label="Task"><span class="mono">${esc(row.task_id)}</span></span><span class="cell" data-label="State">${esc(row.state_label)}</span><span class="cell" data-label="Waiting">${fmtMs(row.elapsed_ms)}</span><span class="cell mono" data-label="Latest">${esc(row.latest)} ${wait}</span></button>`;
      })
      .join("");
  }

  return rows
    .map((row) => {
      const p = stageProgress(row.state_label);
      const steps = [1, 2, 3, 4]
        .map((n) => `<span class="step ${n <= p ? "on" : ""}"></span>`)
        .join("");
      const usual = row.usual_ms === null ? "usual —" : `usual ${fmtMs(row.usual_ms)}`;
      const slow = row.usual_ms !== null && row.elapsed_ms > row.usual_ms * 2 ? "bar-warn" : "";
      return `<button class="prow ${lookClass(row.look)}" data-task="${esc(row.task_id)}" data-stage="${stage}" role="row" tabindex="0"><span class="cell" data-label="Task"><span class="mono">${esc(row.task_id)}</span><span class="sub">${esc(row.role)} · ${esc(row.model ?? "manual")} · try ${row.attempt}/${row.max_attempts}</span></span><span class="cell" data-label="Stage"><span>${esc(row.state_label)}</span><span class="steps">${steps}</span></span><span class="cell" data-label="Time vs usual"><span>${fmtMs(row.elapsed_ms)}</span><span class="bar ${slow}"><span style="width:${Math.min(100, row.usual_ms ? Math.max(8, Math.round((row.elapsed_ms / row.usual_ms) * 50)) : 25)}%"></span></span><span class="sub">${usual}</span></span><span class="cell" data-label="Worker">${lookText(row)}</span><span class="cell mono clip" data-label="Latest">${esc(row.latest)}</span></button>`;
    })
    .join("");
}

export const PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>efk watch</title>
  <style>
    :root { --bg:#0b0d12; --card:#141824; --line:#2a3142; --text:#e6e9ef; --muted:#8b93a7; --ok:#3ddc97; --warn:#f5b14c; --bad:#ff5d6c; --human:#9b8cff; --run:#5aa9ff; }
    * { box-sizing:border-box; }
    body { margin:0; background:var(--bg); color:var(--text); font:14px/1.4 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif; }
    .page { max-width:1400px; margin:0 auto; padding:16px; display:grid; gap:8px; }
    .page > * { min-width:0; }
    .mono { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-variant-numeric:tabular-nums; }
    .muted { color:var(--muted); }
    header { border:1px solid var(--line); background:var(--card); border-radius:12px; padding:12px; display:grid; gap:8px; }
    .h1 { display:flex; align-items:center; justify-content:space-between; gap:8px; min-width:0; }
    .hleft,.hright { display:flex; align-items:center; gap:8px; min-width:0; flex-wrap:wrap; }
    .title { font-size:18px; font-weight:700; }
    .pill { border:1px solid var(--line); border-radius:999px; padding:2px 10px; font-size:12px; }
    .pill.ok { border-color:#2c5a46; color:#9be8c4; }
    .pill.warn { border-color:#6a522a; color:#ffd595; }
    .pill.idle { border-color:#394056; color:#b7bfd3; }
    .counts { display:flex; gap:8px; flex-wrap:wrap; font-size:12px; color:var(--muted); }
    .err { display:none; border:1px solid #5a1b26; background:#3a1118; color:#ffd7dc; border-radius:10px; padding:10px; }
    .reconnect { display:none; border:1px solid #6a522a; background:#30240f; color:#ffe1b0; border-radius:10px; padding:8px 10px; }
    .needs { display:none; border:1px solid #493f6c; background:#2f2846; color:#e6deff; border-radius:12px; padding:12px; }
    .needs h2 { margin:0 0 8px; font-size:14px; }
    .needs-list { display:grid; gap:8px; }
    .needs-item { border:1px solid rgba(255,255,255,.1); border-radius:10px; padding:8px; display:grid; gap:4px; }
    button { background:transparent; color:var(--text); border:1px solid var(--line); border-radius:8px; padding:4px 8px; cursor:pointer; }
    .metrics { display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); gap:8px; }
    .metric { border:1px solid var(--line); background:var(--card); border-radius:12px; padding:10px; display:grid; gap:4px; min-width:0; }
    .metric .k { color:var(--muted); font-size:12px; }
    .metric .v { font-size:20px; font-weight:650; }
    .metric .d { color:var(--muted); font-size:12px; }
    .spark { width:100%; height:26px; }
    .bar { width:100%; height:8px; border-radius:999px; background:#1c2233; overflow:hidden; border:1px solid #2f3951; }
    .bar > span { display:block; height:100%; background:var(--ok); }
    .bar.bar-warn > span { background:var(--warn); }

    .pipeline { border:1px solid var(--line); background:var(--card); border-radius:12px; padding:10px; display:grid; gap:8px; min-width:0; }
    .tabs-wrap { overflow-x:auto; }
    .tabs { display:flex; gap:6px; min-width:max-content; align-items:stretch; }
    .tab { border:1px solid var(--line); border-radius:10px; padding:6px 8px; min-width:160px; text-align:left; background:#121725; }
    .tab[aria-selected="true"] { border-color:var(--run); box-shadow:inset 0 0 0 1px var(--run); }
    .tab .name { font-weight:600; }
    .tab .note { color:var(--muted); font-size:12px; }
    .gate { align-self:center; color:var(--human); font-size:12px; white-space:nowrap; }
    .diamond { width:10px; height:10px; border:1px solid var(--human); display:inline-block; transform:rotate(45deg); margin-right:6px; }
    .controls { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; }
    .rows { display:grid; gap:6px; min-width:0; }
    .prow { width:100%; text-align:left; display:grid; grid-template-columns:2fr 1.5fr 1.5fr 1fr 2fr; gap:8px; border:1px solid var(--line); border-radius:10px; background:#101420; padding:8px; min-width:0; }
    .prow:hover { border-color:#3b4b67; }
    .prow:focus-visible { outline:2px solid var(--run); outline-offset:1px; }
    .row-look-warn { box-shadow:inset 3px 0 0 var(--warn); }
    .row-look-blocked { box-shadow:inset 3px 0 0 var(--bad); }
    .cell { min-width:0; display:grid; gap:4px; }
    .sub { color:var(--muted); font-size:12px; }
    .steps { display:flex; gap:4px; }
    .step { width:16px; height:4px; border-radius:4px; background:#2a3142; }
    .step.on { background:var(--run); }
    .clip { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
    .empty-tab { border:1px dashed var(--line); color:var(--muted); border-radius:10px; padding:14px; }
    .copy { padding:2px 8px; font-size:12px; }
    .release-more { justify-self:start; }

    .bottom { display:grid; grid-template-columns:minmax(0,2fr) minmax(0,1fr); gap:8px; min-width:0; }
    .card { border:1px solid var(--line); background:var(--card); border-radius:12px; padding:10px; min-width:0; display:grid; gap:8px; }
    .card h2 { margin:0; font-size:14px; }
    .activity-filter { display:flex; gap:6px; flex-wrap:wrap; }
    .activity-day { color:var(--muted); font-size:12px; margin-top:8px; }
    .activity-row { border:1px solid var(--line); background:#101420; border-radius:8px; padding:7px; display:grid; grid-template-columns:auto auto 1fr; gap:8px; align-items:center; }
    .activity-row .tag { font-size:11px; border:1px solid var(--line); border-radius:999px; padding:1px 6px; color:var(--muted); }
    .model-row { border:1px solid var(--line); background:#101420; border-radius:8px; padding:8px; display:grid; gap:4px; }

    .drawer-backdrop { position:fixed; inset:0; background:rgba(0,0,0,.55); display:none; }
    .drawer { position:fixed; top:0; right:0; width:min(700px,100vw); height:100vh; border-left:1px solid var(--line); background:#0f1420; padding:12px; display:none; grid-template-rows:auto 1fr; gap:8px; }
    .drawer-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
    .drawer-body { overflow:auto; display:grid; gap:8px; }
    .attempt { border:1px solid var(--line); border-radius:10px; padding:8px; display:grid; gap:6px; }
    .chip { display:inline-block; border:1px solid var(--line); border-radius:999px; padding:1px 8px; font-size:12px; }
    .chip.pass { border-color:#2c5a46; color:#9be8c4; }
    .chip.fail { border-color:#6b2e3a; color:#ffb5be; }
    .table { width:100%; border-collapse:collapse; }
    .table td,.table th { border-bottom:1px solid #263048; padding:4px 0; text-align:left; vertical-align:top; }

    @media (max-width:1100px) {
      .metrics { grid-template-columns:repeat(2,minmax(0,1fr)); }
      .bottom { grid-template-columns:minmax(0,1fr); }
    }

    @media (max-width:760px) {
      .metrics { grid-template-columns:minmax(0,1fr); }
      .prow { grid-template-columns:minmax(0,1fr); }
      .prow .cell::before { content:attr(data-label); color:var(--muted); font-size:11px; }
    }

    @media (prefers-reduced-motion: reduce) {
      *,*::before,*::after { animation:none !important; transition:none !important; }
    }
  </style>
</head>
<body>
  <div class="page">
    <header>
      <div class="h1">
        <div class="hleft">
          <div class="title" id="factory">efk</div>
          <span class="pill idle" id="health">Idle</span>
          <span class="pill" id="mode">Live</span>
          <button id="latest">Go to latest</button>
        </div>
        <div class="hright">
          <div id="fresh" class="mono muted">Last event never</div>
        </div>
      </div>
      <div class="counts mono" id="counts"></div>
    </header>

    <div id="err" class="err" role="alert"></div>
    <div id="reconnect" class="reconnect" role="status">Reconnecting…</div>

    <section id="needs" class="needs" aria-live="polite">
      <h2>Needs you</h2>
      <div id="needs-list" class="needs-list"></div>
    </section>

    <section class="metrics" id="metrics" aria-label="Metrics">
      <article class="metric" aria-describedby="m-shipped-desc"><div class="k">Shipped</div><div class="v mono" id="m-shipped">0</div><div class="d" id="m-shipped-sub"></div><svg class="spark" id="m-spark" viewBox="0 0 140 26" aria-hidden="true"></svg><p class="d" id="m-shipped-desc">How computed: unique tasks with released status.</p></article>
      <article class="metric" aria-describedby="m-first-desc"><div class="k">First-pass rate</div><div class="v mono" id="m-first">—</div><div class="bar"><span id="m-first-bar" style="width:0%"></span></div><p class="d" id="m-first-desc">How computed: first verified verdict per task.</p></article>
      <article class="metric" aria-describedby="m-build-desc"><div class="k">Median build</div><div class="v mono" id="m-build">—</div><p class="d" id="m-build-desc">How computed: median claimed→submitted for completed attempts.</p></article>
      <article class="metric" aria-describedby="m-check-desc"><div class="k">Median check</div><div class="v mono" id="m-check">—</div><p class="d" id="m-check-desc">How computed: median submitted→verified for completed attempts.</p></article>
      <article class="metric" aria-describedby="m-fail-desc"><div class="k">Top failing checks</div><div class="v" id="m-fail">—</div><p class="d" id="m-fail-desc">How computed: non-zero L1 exits and non-1 L2 scores from verdict files.</p></article>
    </section>

    <section class="pipeline" aria-label="Pipeline">
      <div class="tabs-wrap">
        <div class="tabs" id="tablist" role="tablist" aria-label="Pipeline tabs"></div>
      </div>
      <div class="controls">
        <label><input type="checkbox" id="look-only" /> Need a look only</label>
      </div>
      <div id="panel-planning" role="tabpanel" aria-labelledby="tab-planning" hidden></div>
      <div id="panel-producing" role="tabpanel" aria-labelledby="tab-producing" hidden></div>
      <div id="panel-verifying" role="tabpanel" aria-labelledby="tab-verifying" hidden></div>
      <div id="panel-releasing" role="tabpanel" aria-labelledby="tab-releasing" hidden></div>
      <div id="panel-released" role="tabpanel" aria-labelledby="tab-released" hidden></div>
    </section>

    <section class="bottom">
      <section class="card" aria-label="Activity">
        <h2>Activity</h2>
        <div class="activity-filter" id="activity-filter"></div>
        <input id="scrub" type="range" min="1" max="1" value="1" aria-label="Replay scrubber" />
        <div id="activity"></div>
      </section>
      <section class="card" aria-label="Models">
        <h2>Models</h2>
        <div id="models"></div>
      </section>
    </section>
  </div>

  <div id="drawer-backdrop" class="drawer-backdrop"></div>
  <aside id="drawer" class="drawer" role="dialog" aria-modal="true" aria-labelledby="drawer-title" aria-hidden="true" tabindex="-1">
    <div class="drawer-head">
      <strong id="drawer-title">Task details</strong>
      <button id="drawer-close">Close</button>
    </div>
    <div id="drawer-body" class="drawer-body"></div>
  </aside>

<script>
(function(){
  var STATUS_LABELS = ${JSON.stringify(STATUS_LABELS)};
  var TABS = ['planning','producing','verifying','releasing','released'];
  var TAB_LABELS = { planning:'Planning', producing:'Producing', verifying:'Verifying', releasing:'Releasing', released:'Released' };
  var LABELS = {
    plan_added: 'Plan added',
    plan_approved: 'Plan approved',
    task_queued: 'Task queued',
    claimed: 'Claimed',
    submitted: 'Submitted',
    verified_pass: 'Verified pass',
    verified_fail: 'Verified fail',
    blocked_founder: 'Needs you',
    blocked: 'Blocked',
    released: 'Released'
  };

  function byId(id){ return document.getElementById(id); }
  function esc(s){ return String(s).replace(/[&<>"']/g, function(c){ return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c] || c;}); }
  function fmtMs(ms){ if(ms == null) return '—'; var s=Math.max(0,Math.round(ms/1000)); if(s<60) return s+'s'; var m=Math.floor(s/60); return m+'m '+(s%60)+'s'; }
  function fmtAgo(ts){ if(!ts) return 'never'; var ms = Math.max(0, Date.now()-Date.parse(ts)); if(ms<1000) return 'just now'; var s=Math.floor(ms/1000); if(s<60) return s+'s ago'; var m=Math.floor(s/60); if(m<60) return m+'m ago'; var h=Math.floor(m/60); return h+'h '+(m%60)+'m ago'; }
  function day(ts){ return new Date(ts).toISOString().slice(0,10); }

  function defaultTab(v){
    for(var i=0;i<TABS.length;i++){
      var tab=TABS[i];
      var rows=(v.pipeline && v.pipeline[tab]) || [];
      var found = rows.some(function(r){
        var wait = String(r.state_label || '').toLowerCase().indexOf('waiting for you') !== -1;
        var look = r.look === 'blocked' || r.look === 'quiet' || r.look === 'slow';
        return wait || look;
      });
      if(found) return tab;
    }
    return 'producing';
  }

  function rowClass(look){ return look==='blocked' ? 'row-look-blocked' : (look==='quiet' || look==='slow' ? 'row-look-warn' : ''); }
  function lookText(r){
    if(r.look==='blocked') return 'Blocked';
    if(r.look==='quiet') return 'Quiet '+fmtMs(r.heartbeat_ms)+' ago';
    if(r.look==='slow' && r.usual_ms) return Math.max(2, Math.floor(r.elapsed_ms/r.usual_ms))+'× usual';
    return r.heartbeat_ms==null ? '—' : fmtMs(r.heartbeat_ms)+' ago';
  }
  function stageProgress(label){ var l=String(label||'').toLowerCase(); if(l.indexOf('released')!==-1) return 4; if(l.indexOf('waiting for you')!==-1 || l.indexOf('releasing')!==-1) return 4; if(l.indexOf('checking')!==-1 || l.indexOf('failed checks')!==-1) return 3; if(l.indexOf('building')!==-1 || l.indexOf('blocked')!==-1) return 2; return 1; }

  function renderRows(stage, rows){
    if(rows.length===0) return '<div class="empty-tab">Nothing here right now.</div>';
    if(stage==='released'){
      var visible = rows.slice(0, showAllReleased ? rows.length : 10);
      var body = visible.map(function(r){
        var dots = (r.attempts||[]).map(function(a){ return '<span class="dot '+esc(a)+'"></span>'; }).join('');
        return '<button class="prow '+rowClass(r.look)+'" data-task="'+esc(r.task_id)+'" role="row" tabindex="0"><span class="cell" data-label="Task"><span class="mono">'+esc(r.task_id)+'</span><span class="sub">PR #'+(r.pr==null?'—':r.pr)+' '+dots+'</span></span><span class="cell" data-label="State">'+esc(r.state_label)+'</span><span class="cell" data-label="Time">build '+fmtMs(r.elapsed_ms)+' · check '+fmtMs(r.usual_ms)+'</span><span class="cell" data-label="When">'+fmtAgo(r.since)+'</span></button>';
      }).join('');
      if(rows.length>10 && !showAllReleased) body += '<button class="release-more" id="show-all">Show all</button>';
      return body;
    }
    if(stage==='planning' || stage==='releasing'){
      return rows.map(function(r){
        var copy = String(r.state_label||'').toLowerCase().indexOf('waiting for you')!==-1 ? '<button class="copy" data-copy="'+esc(r.latest)+'">Copy</button>' : '';
        return '<button class="prow '+rowClass(r.look)+'" data-task="'+esc(r.task_id)+'" role="row" tabindex="0"><span class="cell" data-label="Task"><span class="mono">'+esc(r.task_id)+'</span></span><span class="cell" data-label="State">'+esc(r.state_label)+'</span><span class="cell" data-label="Waiting">'+fmtMs(r.elapsed_ms)+'</span><span class="cell mono clip" data-label="Latest">'+esc(r.latest)+' '+copy+'</span></button>';
      }).join('');
    }
    return rows.map(function(r){
      var p = stageProgress(r.state_label);
      var steps = [1,2,3,4].map(function(n){ return '<span class="step '+(n<=p?'on':'')+'"></span>'; }).join('');
      var usual = r.usual_ms==null ? 'usual —' : ('usual '+fmtMs(r.usual_ms));
      var slow = r.usual_ms!=null && r.elapsed_ms>r.usual_ms*2 ? 'bar-warn' : '';
      var width = r.usual_ms ? Math.min(100, Math.max(8, Math.round((r.elapsed_ms/r.usual_ms)*50))) : 25;
      return '<button class="prow '+rowClass(r.look)+'" data-task="'+esc(r.task_id)+'" role="row" tabindex="0"><span class="cell" data-label="Task"><span class="mono">'+esc(r.task_id)+'</span><span class="sub">'+esc(r.role)+' · '+esc(r.model||'manual')+' · try '+r.attempt+'/'+r.max_attempts+'</span></span><span class="cell" data-label="Stage"><span>'+esc(r.state_label)+'</span><span class="steps">'+steps+'</span></span><span class="cell" data-label="Time vs usual"><span>'+fmtMs(r.elapsed_ms)+'</span><span class="bar '+slow+'"><span style="width:'+width+'%"></span></span><span class="sub">'+usual+'</span></span><span class="cell" data-label="Worker">'+lookText(r)+'</span><span class="cell mono clip" data-label="Latest">'+esc(r.latest)+'</span></button>';
    }).join('');
  }

  function gateMarkup(){
    return {
      planning: '',
      producing: '<span class="gate" aria-hidden="true"><span class="diamond"></span>you approve</span>',
      verifying: '',
      releasing: '<span class="gate" aria-hidden="true"><span class="diamond"></span>you release</span>',
      released: ''
    };
  }

  var state = {
    view: null,
    live: true,
    selected: 'producing',
    showLookOnly: false,
    activityFilter: 'all',
    showAllReleased: false,
    seq: 1,
    reconnecting: false,
    focusReturn: null
  };
  var showAllReleased = false;
  var es = null;

  var tablist = byId('tablist');
  var err = byId('err');
  var reconnect = byId('reconnect');
  var drawer = byId('drawer');
  var drawerBackdrop = byId('drawer-backdrop');
  var drawerBody = byId('drawer-body');
  var drawerClose = byId('drawer-close');

  function setError(message){ err.textContent=message||''; err.style.display=message?'block':'none'; }
  function setReconnect(on){ reconnect.style.display=on?'block':'none'; state.reconnecting=on; }

  function drawMetrics(v){
    byId('m-shipped').textContent = String(v.metrics.shipped_total || 0);
    byId('m-shipped-sub').textContent = (v.metrics.shipped_7d || 0) + ' in the last 7 days';
    var first = v.metrics.first_pass_rate == null ? null : Math.round(v.metrics.first_pass_rate*100);
    byId('m-first').textContent = first==null ? '—' : first + '%';
    byId('m-first-bar').style.width = first==null ? '0%' : first + '%';
    byId('m-build').textContent = fmtMs(v.metrics.median_build_ms);
    byId('m-check').textContent = fmtMs(v.metrics.median_verify_ms);
    byId('m-fail').textContent = (v.metrics.top_failing_checks || []).map(function(c){ return c.id + ' (' + c.count + ')'; }).join(', ') || 'None';

    var vals = v.metrics.shipped_per_day || [];
    var max = Math.max(1, vals.reduce(function(a,b){ return Math.max(a,b); }, 0));
    var step = vals.length>1 ? 130/(vals.length-1) : 130;
    var points = vals.map(function(n,i){ var x=5+i*step; var y=21-((n/max)*18); return x.toFixed(1)+','+y.toFixed(1); }).join(' ');
    byId('m-spark').innerHTML = '<polyline points="'+points+'" fill="none" stroke="var(--run)" stroke-width="2" />';
  }

  function drawHeader(v){
    byId('factory').textContent = v.factory;
    var health = byId('health');
    if(v.health==='needs_you'){ health.textContent='Needs you'; health.className='pill warn'; }
    else if(v.health==='running'){ health.textContent='Running'; health.className='pill ok'; }
    else { health.textContent='Idle'; health.className='pill idle'; }
    byId('mode').textContent = state.live ? 'Live' : ('Replay #' + state.seq);
    byId('fresh').textContent = v.last_event_ts ? ('Last event ' + fmtAgo(v.last_event_ts)) : 'Last event never';
    byId('counts').textContent = 'Planning '+v.counts.planning+' · Producing '+v.counts.producing+' · Verifying '+v.counts.verifying+' · Releasing '+v.counts.releasing+' · Released '+v.counts.released;
  }

  function drawNeeds(v){
    var wrap = byId('needs');
    var list = byId('needs-list');
    if(!v.needs_you || v.needs_you.length===0){ wrap.style.display='none'; list.innerHTML=''; return; }
    wrap.style.display='block';
    list.innerHTML = v.needs_you.map(function(n){
      return '<article class="needs-item"><div><strong>'+esc(n.title)+'</strong></div><div>'+esc(n.reason)+'</div><div class="sub">Waiting '+fmtMs(n.waited_ms)+'</div><div class="mono">'+esc(n.command)+'</div><div><button class="copy" data-copy="'+esc(n.command)+'">Copy</button></div></article>';
    }).join('');
  }

  function noteFor(tab, rows){
    var look = rows.filter(function(r){ return r.look==='blocked' || r.look==='quiet' || r.look==='slow'; }).length;
    var waits = rows.filter(function(r){ return String(r.state_label||'').toLowerCase().indexOf('waiting for you')!==-1; }).length;
    if(tab==='released') return '+' + (state.view.metrics.shipped_7d || 0) + ' today';
    if(waits>0) return waits + ' waits for you';
    if(look>0) return look + ' need a look';
    return rows.length + ' in queue';
  }

  function drawTabs(v){
    var gates = gateMarkup();
    tablist.innerHTML = TABS.map(function(tab){
      var rows = v.pipeline[tab] || [];
      var selected = state.selected===tab;
      var label = TAB_LABELS[tab];
      var id = 'tab-'+tab;
      return (gates[tab] || '') + '<button id="'+id+'" role="tab" class="tab" aria-controls="panel-'+tab+'" aria-selected="'+(selected?'true':'false')+'" tabindex="'+(selected?'0':'-1')+'"><div class="name">'+label+' · '+rows.length+'</div><div class="note">'+esc(noteFor(tab, rows))+'</div></button>';
    }).join('');

    TABS.forEach(function(tab){
      var panel = byId('panel-'+tab);
      panel.hidden = state.selected!==tab;
      if(state.selected!==tab) return;
      var rows = (v.pipeline[tab]||[]).filter(function(r){
        if(!state.showLookOnly) return true;
        return r.look==='blocked' || r.look==='quiet' || r.look==='slow';
      });
      panel.innerHTML = '<div class="rows">'+renderRows(tab, rows)+'</div>';
    });

    var showAll = byId('show-all');
    if(showAll) showAll.addEventListener('click', function(){ showAllReleased = true; drawTabs(state.view); });

    tablist.querySelectorAll('[role="tab"]').forEach(function(btn){
      btn.addEventListener('click', function(){ state.selected = btn.id.replace('tab-',''); showAllReleased=false; drawTabs(v); });
      btn.addEventListener('keydown', function(e){
        var idx = TABS.indexOf(state.selected);
        if(e.key==='ArrowRight') idx = (idx+1)%TABS.length;
        if(e.key==='ArrowLeft') idx = (idx-1+TABS.length)%TABS.length;
        if(e.key==='ArrowRight' || e.key==='ArrowLeft'){
          e.preventDefault();
          state.selected = TABS[idx];
          drawTabs(v);
          var next = byId('tab-'+state.selected); if(next) next.focus();
        }
      });
    });

    document.querySelectorAll('.prow').forEach(function(row){
      var open = function(){ openTask(row.getAttribute('data-task'), row); };
      row.addEventListener('click', open);
      row.addEventListener('keydown', function(e){ if(e.key==='Enter'){ e.preventDefault(); open(); } });
    });

    document.querySelectorAll('[data-copy]').forEach(function(btn){
      btn.addEventListener('click', function(ev){ ev.stopPropagation(); var t=btn.getAttribute('data-copy')||''; if(navigator.clipboard) navigator.clipboard.writeText(t).catch(function(){}); });
    });
  }

  function drawActivity(v){
    var root = byId('activity');
    var items = (v.timeline || []).slice().sort(function(a,b){ return b.seq-a.seq; });
    items = items.filter(function(t){
      if(state.activityFilter==='all') return true;
      if(state.activityFilter==='failures') return t.event==='verified_fail' || t.event==='blocked' || t.event==='blocked_founder';
      if(state.activityFilter==='releases') return t.event==='released';
      if(state.activityFilter==='approvals') return t.event==='plan_approved' || t.event==='blocked_founder';
      return true;
    });

    if(v.seq===0){
      root.innerHTML = '<div class="empty-tab">No plans yet — add one with efk plan add</div>';
      return;
    }

    var currentDay = '';
    root.innerHTML = items.map(function(t){
      var d = day(t.ts);
      var heading = d===currentDay ? '' : '<div class="activity-day">'+d+'</div>';
      currentDay = d;
      return heading + '<button class="activity-row" data-task="'+esc(t.task_id||'')+'"><span class="mono">#'+t.seq+'</span><span class="tag">'+esc(LABELS[t.event] || t.event)+'</span><span class="clip">'+esc(t.label)+'</span></button>';
    }).join('') || '<div class="empty-tab">Nothing here right now.</div>';

    root.querySelectorAll('.activity-row').forEach(function(btn){
      btn.addEventListener('click', function(){ var id = btn.getAttribute('data-task'); if(id) openTask(id, btn); });
    });
  }

  function drawActivityFilter(){
    var filters = [
      ['all','All'], ['failures','Failures'], ['releases','Releases'], ['approvals','Approvals']
    ];
    byId('activity-filter').innerHTML = filters.map(function(f){
      var id=f[0], label=f[1];
      return '<button data-filter="'+id+'" aria-pressed="'+(state.activityFilter===id?'true':'false')+'">'+label+'</button>';
    }).join('');
    byId('activity-filter').querySelectorAll('[data-filter]').forEach(function(btn){
      btn.addEventListener('click', function(){ state.activityFilter = btn.getAttribute('data-filter') || 'all'; drawActivityFilter(); if(state.view) drawActivity(state.view); });
    });
  }

  function drawModels(v){
    var root = byId('models');
    var rows = v.models || [];
    root.innerHTML = rows.map(function(m){
      var fp = m.first_pass_rate==null ? '—' : Math.round(m.first_pass_rate*100)+'%';
      return '<div class="model-row"><div><strong>'+esc(m.role)+'</strong> <span class="sub">'+esc(m.adapter||'manual')+' · '+esc(m.model||'n/a')+'</span></div><div class="sub">attempts '+m.attempts+' · pass '+m.pass+' · fail '+m.fail+' · first pass '+fp+'</div><div class="sub">median '+fmtMs(m.median_ms)+'</div></div>';
    }).join('') || '<div class="empty-tab">Nothing here right now.</div>';
  }

  function openDrawer(){
    drawer.style.display='grid';
    drawerBackdrop.style.display='block';
    drawer.setAttribute('aria-hidden','false');
    drawer.focus();
  }
  function closeDrawer(){
    drawer.style.display='none';
    drawerBackdrop.style.display='none';
    drawer.setAttribute('aria-hidden','true');
    if(state.focusReturn && typeof state.focusReturn.focus==='function') state.focusReturn.focus();
  }

  async function openTask(taskId, el){
    if(!taskId) return;
    state.focusReturn = el || null;
    drawerBody.innerHTML = '<div class="muted">Loading…</div>';
    openDrawer();
    try {
      var q = state.live ? '' : ('?seq=' + encodeURIComponent(String(state.seq)));
      var res = await fetch('/api/task/' + encodeURIComponent(taskId) + q);
      if(!res.ok){ drawerBody.innerHTML = '<div class="empty-tab">Task not found.</div>'; return; }
      var t = await res.json();
      var attempts = (t.attempts || []).slice().reverse();
      drawerBody.innerHTML = '<div class="sub mono">'+esc(t.task_id)+' · '+esc(t.plan_id)+' · '+esc(t.tier)+'</div>' + attempts.map(function(a){
        var chip = a.pass===true ? '<span class="chip pass">Passed</span>' : a.pass===false ? '<span class="chip fail">Failed</span>' : '<span class="chip">Running</span>';
        var l1 = (a.l1 || []).map(function(r){ return '<tr><td>'+esc(String(r.id||''))+'</td><td>'+esc(String(r.code||''))+'</td><td>'+((r.timedOut===true)?'yes':'no')+'</td></tr>'; }).join('') || '<tr><td colspan="3">none</td></tr>';
        var l2Rows = (a.l2 || []).map(function(r){ return '<tr><td>'+esc(String(r.id||''))+'</td><td>'+esc(String(r.score||''))+'</td><td>'+esc(String(r.citation||''))+'</td></tr>'; }).join('');
        var l2 = l2Rows || '<tr><td colspan="3">not run (L1 failed)</td></tr>';
        var unread = a.unreadable ? '<div class="chip fail">Couldn't read file</div>' : '';
        return '<section class="attempt"><div><strong>'+esc(a.run_id)+'</strong> '+chip+' '+unread+'</div><div class="sub">model '+esc(a.model||'n/a')+' · build '+fmtMs(a.build_ms)+' · check '+fmtMs(a.verify_ms)+'</div><div><strong>L1</strong><table class="table"><tr><th>id</th><th>exit code</th><th>timed out</th></tr>'+l1+'</table></div><div><strong>L2</strong><table class="table"><tr><th>id</th><th>score</th><th>citation</th></tr>'+l2+'</table></div></section>';
      }).join('');

      var prText = 'PR #' + (t.pr==null ? '—' : t.pr);
      if(t.pr_url) prText = '<a href="'+esc(t.pr_url)+'" target="_blank" rel="noreferrer">'+prText+'</a>';
      drawerBody.innerHTML += '<section class="attempt"><div>'+prText+'</div><div><strong>Builder notes</strong></div><pre class="mono">'+esc((t.progress_tail || []).join('\n'))+'</pre></section>';
    } catch (_e) {
      drawerBody.innerHTML = '<div class="empty-tab">Couldn't load task details.</div>';
    }
  }

  function draw(v){
    state.view = v;
    if(!state.selected) state.selected = defaultTab(v);
    drawHeader(v);
    drawNeeds(v);
    drawMetrics(v);
    drawTabs(v);
    drawActivity(v);
    drawModels(v);
  }

  function connect(){
    if(es) es.close();
    es = new EventSource('/api/stream');
    es.addEventListener('open', function(){ setReconnect(false); });
    es.addEventListener('view', function(ev){
      setError('');
      var v = JSON.parse(ev.data);
      if(state.live){ state.seq = Math.max(1, v.seq || 1); byId('scrub').value = String(state.seq); draw(v); }
      byId('scrub').max = String(Math.max(1, v.seq || 1));
    });
    es.addEventListener('error', function(ev){
      setReconnect(true);
      try {
        if(ev && ev.data){
          var d = JSON.parse(ev.data);
          setError('Event log unreadable: ' + (d.message || 'unknown error'));
        }
      } catch(_e) {}
    });
  }

  byId('look-only').addEventListener('change', function(e){ state.showLookOnly = !!e.target.checked; if(state.view) drawTabs(state.view); });
  byId('latest').addEventListener('click', function(){ state.live=true; if(state.view) draw(state.view); });
  byId('scrub').addEventListener('input', function(e){
    state.live=false;
    state.seq = Number(e.target.value || 1);
    fetch('/api/view?seq='+state.seq).then(function(r){ return r.ok ? r.json() : null; }).then(function(v){ if(v) draw(v); });
  });

  drawerClose.addEventListener('click', closeDrawer);
  drawerBackdrop.addEventListener('click', closeDrawer);
  document.addEventListener('keydown', function(e){
    if(e.key==='Escape' && drawer.style.display==='grid') closeDrawer();
    if(e.key==='ArrowLeft' && document.activeElement===byId('scrub')){}
  });
  drawer.addEventListener('keydown', function(e){
    if(e.key!=='Tab') return;
    var focusable = drawer.querySelectorAll('button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])');
    if(!focusable.length) return;
    var first = focusable[0];
    var last = focusable[focusable.length-1];
    if(e.shiftKey && document.activeElement===first){ e.preventDefault(); last.focus(); }
    else if(!e.shiftKey && document.activeElement===last){ e.preventDefault(); first.focus(); }
  });

  drawActivityFilter();
  connect();
})();
</script>
</body>
</html>
`;
