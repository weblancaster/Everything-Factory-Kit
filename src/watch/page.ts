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

export function animationDurationMs(animate: boolean, prefersReducedMotion: boolean): number {
  if (!animate) return 0;
  return prefersReducedMotion ? 0 : 900;
}

export function stackedTokenY(baseY: number, index: number, count: number): number {
  return baseY + (index - (count - 1) / 2) * 22;
}

const STATUS_META = {
  awaiting_approval: { label: STATUS_LABELS.awaiting_approval, icon: "⏳", stroke: "var(--muted)", fill: "transparent", pulse: false },
  queued: { label: STATUS_LABELS.queued, icon: "⏳", stroke: "var(--text)", fill: "transparent", pulse: false },
  claimed: { label: STATUS_LABELS.claimed, icon: "⏳", stroke: "var(--warn)", fill: "transparent", pulse: true },
  submitted: { label: STATUS_LABELS.submitted, icon: "⏳", stroke: "var(--text)", fill: "var(--card)", pulse: false },
  verified_pass: { label: STATUS_LABELS.verified_pass, icon: "✓", stroke: "var(--ok)", fill: "var(--card)", pulse: false },
  verified_fail: { label: STATUS_LABELS.verified_fail, icon: "✕", stroke: "var(--bad)", fill: "var(--card)", pulse: false },
  blocked_founder: { label: STATUS_LABELS.blocked_founder, icon: "!", stroke: "var(--human)", fill: "var(--card)", pulse: false },
  blocked: { label: STATUS_LABELS.blocked, icon: "!", stroke: "var(--bad)", fill: "var(--card)", pulse: false },
  released: { label: STATUS_LABELS.released, icon: "✓", stroke: "var(--ok)", fill: "var(--card)", pulse: false },
} as const;

export const PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>efk watch</title>
  <style>
    :root { --bg:#0b0d12; --card:#141824; --line:#2a3142; --text:#e6e9ef; --muted:#8b93a7; --ok:#3ddc97; --warn:#f5b14c; --bad:#ff5d6c; --human:#9b8cff; }
    * { box-sizing: border-box; }
    body { margin:0; background:var(--bg); color:var(--text); font-family:ui-sans-serif,system-ui; }
    header { display:flex; justify-content:space-between; align-items:center; padding:12px 16px; border-bottom:1px solid var(--line); gap:12px; }
    .left { display:flex; align-items:center; gap:10px; }
    .pill { border:1px solid var(--line); border-radius:999px; padding:2px 8px; color:var(--muted); }
    button { background:transparent; color:var(--text); border:1px solid var(--line); border-radius:8px; padding:4px 8px; cursor:pointer; }
    .wrap { display:grid; grid-template-columns:1fr 320px; gap:12px; padding:12px; }
    .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:10px; }
    section h2 { margin:0 0 8px; font-size:14px; }
    svg { width:100%; height:auto; display:block; border:1px solid var(--line); border-radius:10px; background:#0f1320; }
    .mono { font-variant-numeric: tabular-nums; }
    ul { margin:0; padding-left:18px; }
    .timeline { margin-top:12px; }
    #banner { display:none; margin:0 12px; padding:8px 12px; background:#2f2846; color:#ddd3ff; border:1px solid #493f6c; border-radius:8px; }
    .error { display:none; margin:0 12px; padding:8px 12px; background:#3a1118; color:#ffd7dc; border:1px solid #5a1b26; border-radius:8px; }
    .muted { color:var(--muted); }
  </style>
</head>
<body>
  <header>
    <div class="left">
      <strong id="factory">efk</strong>
      <span class="pill" id="mode">Live</span>
      <button id="live">Go live</button>
    </div>
    <div class="mono" id="fresh">Last event never</div>
  </header>
  <div id="banner" role="status"></div>
  <div id="err" class="error" role="alert"></div>
  <div class="wrap">
    <main>
      <svg id="canvas" viewBox="0 0 1200 560" role="img" aria-label="Factory pipeline view"></svg>
      <section class="card timeline" aria-label="Timeline">
        <h2>Timeline</h2>
        <ul id="timeline"></ul>
        <input id="scrub" type="range" min="1" max="1" value="1" style="width:100%" />
      </section>
    </main>
    <aside>
      <section class="card" aria-label="Now"><h2>Now</h2><ul id="now"></ul></section>
      <section class="card" aria-label="Needs you"><h2>Needs you</h2><ul id="needs-you"></ul></section>
      <section class="card" aria-label="Stats"><h2>Stats</h2><div id="stats"></div></section>
    </aside>
  </div>
<script>
(function () {
  var STAGE_X = { PLAN: 120, PRODUCE: 420, VERIFY: 720, RELEASE: 1020 };
  var GATE_X = { approve_plan: 270, founder_release: 870 };
  var STATUS_META = ${JSON.stringify(STATUS_META)};

  var EMPTY_NOW_MSG = 'No work yet. Run \`efk plan add <file>\`.';
  function byId(id) { return document.getElementById(id); }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] || c; }); }
  function minsAgo(ts) { return Math.max(0, Math.floor((Date.now() - Date.parse(ts)) / 60000)); }
  function fmtAgo(ts) {
    var m = minsAgo(ts);
    if (m < 1) return 'just now';
    if (m < 60) return m + 'm ago';
    var h = Math.floor(m / 60);
    return h + 'h ' + (m % 60) + 'm ago';
  }

  var svg = byId('canvas');
  var fresh = byId('fresh');
  var timeline = byId('timeline');
  var nowList = byId('now');
  var needsList = byId('needs-you');
  var stats = byId('stats');
  var scrub = byId('scrub');
  var err = byId('err');
  var liveBtn = byId('live');
  var banner = byId('banner');

  var latest = null;
  var live = true;
  var es = null;
  var rolePos = new Map();
  var prevPos = new Map();
  var activityByRun = new Map();

  function animationDuration(animate, reduce) { return animate ? (reduce ? 0 : 900) : 0; }

  function setError(msg) {
    err.textContent = msg;
    err.style.display = msg ? 'block' : 'none';
  }

  function markHeartbeat(runId) {
    var dot = document.querySelector('[data-heart="' + runId + '"]');
    if (!dot) return;
    dot.setAttribute('fill', 'var(--ok)');
    setTimeout(function () { if (dot) dot.setAttribute('fill', 'var(--line)'); }, 200);
  }

  function edgePath(from, to) {
    var cx = (from[0] + to[0]) / 2;
    return 'M' + from[0] + ' ' + from[1] + ' C' + cx + ' ' + from[1] + ',' + cx + ' ' + to[1] + ',' + to[0] + ' ' + to[1];
  }

  function posXY(pos) {
    if (pos.at === 'stage_inbox') return [STAGE_X[pos.stage] || 120, 70];
    if (pos.at === 'gate') return [GATE_X[pos.gate] || 270, 160];
    if (pos.at === 'shipped') return [1150, 260];
    return rolePos.get(pos.role) || [420, 180];
  }

  function posKey(pos) {
    if (pos.at === 'stage_inbox') return 'stage:' + pos.stage;
    if (pos.at === 'gate') return 'gate:' + pos.gate;
    if (pos.at === 'shipped') return 'shipped';
    return 'role:' + pos.role;
  }

  function computeTokenCoords(tokens) {
    var groups = new Map();
    for (var i = 0; i < tokens.length; i++) {
      var t = tokens[i];
      var key = posKey(t.pos);
      var row = groups.get(key) || [];
      row.push(t);
      groups.set(key, row);
    }
    var coords = new Map();
    groups.forEach(function (group) {
      for (var i = 0; i < group.length; i++) {
        var t = group[i];
        var base = posXY(t.pos);
        var y = base[1] + (i - (group.length - 1) / 2) * 22;
        coords.set(t.task_id, [base[0], y]);
      }
    });
    return coords;
  }

  function animateMove(el, from, to, duration) {
    if (duration === 0) return;
    var ns = 'http://www.w3.org/2000/svg';
    var p = document.createElementNS(ns, 'path');
    p.setAttribute('d', edgePath(from, to));
    p.setAttribute('fill', 'none');
    p.setAttribute('stroke', 'none');
    svg.appendChild(p);
    var len = p.getTotalLength();
    var start = performance.now();
    function ease(t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }
    function tick(now) {
      var k = Math.min(1, (now - start) / duration);
      var pt = p.getPointAtLength(len * ease(k));
      el.setAttribute('transform', 'translate(' + pt.x + ' ' + pt.y + ')');
      if (k < 1) requestAnimationFrame(tick);
      else p.remove();
    }
    requestAnimationFrame(tick);
  }

  function draw(v, animate) {
    latest = v;
    byId('factory').textContent = v.factory;
    byId('mode').textContent = live ? 'Live' : 'Replay';
    scrub.max = String(Math.max(1, v.seq));
    if (live) scrub.value = String(Math.max(1, v.seq));

    fresh.textContent = v.last_event_ts ? ('Last event ' + fmtAgo(v.last_event_ts)) : 'Last event never';

    if (v.reset) {
      banner.textContent = 'Factory was reset — new board';
      banner.style.display = 'block';
    } else {
      banner.style.display = 'none';
    }

    timeline.innerHTML = v.timeline.map(function (t) {
      return '<li class="mono">#' + t.seq + ' ' + esc(t.label) + '</li>';
    }).join('');

    needsList.innerHTML = v.needs_you.map(function (n) {
      return '<li><code>' + esc(n.command) + '</code></li>';
    }).join('') || '<li>None</li>';

    if (v.seq === 0) {
      nowList.innerHTML = '<li>' + esc(EMPTY_NOW_MSG) + '</li>';
    } else {
      nowList.innerHTML = v.now.map(function (n) {
        var a = n.run_id && activityByRun.get(n.run_id);
        var lines = a ? a.lines.slice(-3) : [];
        var quiet = a && Date.now() - a.lastTs > 120000 ? (' <span class="muted">Quiet for ' + Math.floor((Date.now() - a.lastTs) / 60000) + 'm</span>') : '';
        var stale = n.stuck ? ' <strong>Possibly stuck</strong>' : '';
        var ticker = lines.length ? ('<div class="muted">' + lines.map(esc).join('<br/>') + '</div>') : '';
        return '<li><span class="mono">' + esc(n.task_id) + '</span> @ ' + esc(n.role) + stale + quiet + ticker + '</li>';
      }).join('') || '<li>Idle</li>';
    }

    stats.textContent = 'Shipped: ' + v.stats.shipped + ' • First pass: ' + (v.stats.first_pass_rate == null ? 'n/a' : Math.round(v.stats.first_pass_rate * 100) + '%');

    rolePos = new Map();
    var roleCards = [];
    for (var s = 0; s < v.stages.length; s++) {
      var stage = v.stages[s];
      var x = STAGE_X[stage.id];
      for (var r = 0; r < stage.roles.length; r++) {
        var role = stage.roles[r];
        var y = 120 + r * 88;
        rolePos.set(role.id, [x, y + 32]);
        var current = v.now.find(function (n) { return n.role === role.id; });
        var run = current && current.run_id ? activityByRun.get(current.run_id) : null;
        var lines = run ? run.lines.slice(-3) : [];
        var quietText = run && Date.now() - run.lastTs > 120000 ? ('Quiet for ' + Math.floor((Date.now() - run.lastTs) / 60000) + 'm') : '';
        var blip = current && current.run_id ? '<circle data-heart="' + esc(current.run_id) + '" cx="' + (x + 182) + '" cy="' + (y + 12) + '" r="5" fill="var(--line)" />' : '';
        var ticker = lines.map(function (line, i) {
          return '<text x="' + (x - 94) + '" y="' + (y + 48 + i * 11) + '" font-size="10" fill="var(--muted)">' + esc(line) + '</text>';
        }).join('');
        var quietLine = quietText ? '<text x="' + (x - 94) + '" y="' + (y + 82) + '" font-size="10" fill="var(--muted)">' + esc(quietText) + '</text>' : '';
        roleCards.push(
          '<rect x="' + (x - 100) + '" y="' + y + '" width="200" height="64" rx="8" fill="var(--card)" stroke="var(--line)" />' +
          '<text x="' + (x - 92) + '" y="' + (y + 16) + '" font-size="12" fill="var(--text)">' + esc(role.id) + '</text>' +
          '<text x="' + (x - 92) + '" y="' + (y + 30) + '" font-size="10" fill="var(--muted)">' + esc(role.adapter || 'manual') + ' · ' + esc(role.model || 'n/a') + '</text>' +
          blip + ticker + quietLine
        );
      }
    }

    var gateApprove = v.gates.find(function (g) { return g.id === 'approve_plan'; });
    var gateRelease = v.gates.find(function (g) { return g.id === 'founder_release'; });
    var gateAClass = gateApprove && gateApprove.waiting.length ? 'gate-glow' : '';
    var gateRClass = gateRelease && gateRelease.waiting.length ? 'gate-glow' : '';
    var tokenCoords = computeTokenCoords(v.tokens);

    var tokens = v.tokens.map(function (t) {
      var meta = STATUS_META[t.status] || STATUS_META.queued;
      var p = tokenCoords.get(t.task_id) || posXY(t.pos);
      var pulse = meta.pulse ? 'token-pulse' : '';
      var label = t.task_id + ': ' + meta.label;
      return '<g data-task="' + esc(t.task_id) + '" class="' + pulse + ' fade-in" transform="translate(' + p[0] + ' ' + p[1] + ')" aria-label="' + esc(label) + '">' +
        '<circle cx="0" cy="0" r="10" fill="' + meta.fill + '" stroke="' + meta.stroke + '" stroke-width="2" />' +
        '<text x="-4" y="4" font-size="12">' + meta.icon + '</text>' +
        '<text x="14" y="4" font-size="12" fill="var(--text)">' + esc(t.task_id) + '</text>' +
        '</g>';
    }).join('');

    svg.innerHTML = '<style>' +
      '.token-pulse{animation:pulse 1200ms ease-in-out infinite;} .gate-glow{filter:drop-shadow(0 0 4px var(--human));} .fade-in{animation:fade-in 250ms ease-out;}' +
      '@keyframes pulse{0%,100%{opacity:1}50%{opacity:.5}} @keyframes fade-in{from{opacity:0}to{opacity:1}}' +
      '@media (prefers-reduced-motion: reduce){.token-pulse{animation:none;} .fade-in{animation:none;}}' +
      '</style>' +
      '<text x="120" y="40" fill="var(--muted)">PLAN</text>' +
      '<text x="420" y="40" fill="var(--muted)">PRODUCE</text>' +
      '<text x="720" y="40" fill="var(--muted)">VERIFY</text>' +
      '<text x="1020" y="40" fill="var(--muted)">RELEASE</text>' +
      '<path d="M120 160 C220 160,320 160,420 160" stroke="var(--line)" fill="none"/>' +
      '<path d="M420 160 C520 160,620 160,720 160" stroke="var(--line)" fill="none"/>' +
      '<path d="M720 160 C820 160,920 160,1020 160" stroke="var(--line)" fill="none"/>' +
      '<path d="M720 180 C620 220,520 220,420 180" stroke="var(--line)" stroke-dasharray="5 4" fill="none" opacity="0.45"/>' +
      '<rect class="' + gateAClass + '" x="260" y="150" width="20" height="20" transform="rotate(45 270 160)" fill="none" stroke="var(--human)" />' +
      '<rect class="' + gateRClass + '" x="860" y="150" width="20" height="20" transform="rotate(45 870 160)" fill="none" stroke="var(--human)" />' +
      '<text x="248" y="190" font-size="10" fill="var(--muted)">Approve plan</text>' +
      '<text x="836" y="190" font-size="10" fill="var(--muted)">Founder release</text>' +
      '<text x="1108" y="300" fill="var(--muted)">Shipped</text>' +
      roleCards.join('') +
      tokens;

    var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var duration = animationDuration(animate, reduce);
    var moved = v.tokens.map(function (t) {
      return { id: t.task_id, to: tokenCoords.get(t.task_id) || posXY(t.pos) };
    });

    for (var i = 0; i < moved.length; i++) {
      var m = moved[i];
      var el = svg.querySelector('[data-task="' + CSS.escape(m.id) + '"]');
      if (!el) continue;
      var from = prevPos.get(m.id);
      if (!from) {
        if (duration > 0) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 250, easing: 'ease-out' });
      } else if (from[0] !== m.to[0] || from[1] !== m.to[1]) {
        animateMove(el, from, m.to, duration);
      }
      prevPos.set(m.id, m.to);
    }
    var ids = new Set(moved.map(function (m) { return m.id; }));
    Array.from(prevPos.keys()).forEach(function (id) { if (!ids.has(id)) prevPos.delete(id); });
  }

  function loadSeq(n) {
    fetch('/api/view?seq=' + n).then(function (r) { return r.ok ? r.json() : null; }).then(function (v) { if (v) draw(v, false); });
  }

  function connect() {
    if (es) es.close();
    es = new EventSource('/api/stream');
    es.addEventListener('view', function (ev) {
      var v = JSON.parse(ev.data);
      if (!live) { scrub.max = String(Math.max(1, v.seq)); return; }
      setError('');
      draw(v, true);
    });
    es.addEventListener('activity', function (ev) {
      var a = JSON.parse(ev.data);
      var runId = String(a.run_id || '');
      if (!runId) return;
      var row = activityByRun.get(runId) || { lines: [], lastTs: Date.now() };
      row.lines.push(String(a.line || '').slice(0, 200));
      if (row.lines.length > 3) row.lines.shift();
      row.lastTs = Date.now();
      activityByRun.set(runId, row);
      markHeartbeat(runId);
      if (latest) draw(latest, false);
    });
    es.addEventListener('error', function (ev) {
      try {
        var d = JSON.parse(ev.data);
        setError('Event log unreadable: ' + d.message);
      } catch (_e) {
        setError('Event log unreadable: unknown error');
      }
    });
  }

  scrub.addEventListener('input', function () {
    live = false;
    loadSeq(scrub.value);
  });

  liveBtn.addEventListener('click', function () {
    live = true;
    if (latest) draw(latest, false);
  });

  window.addEventListener('keydown', function (e) {
    var current = Number(scrub.value);
    if (e.key === 'ArrowLeft') { live = false; scrub.value = String(Math.max(1, current - 1)); loadSeq(scrub.value); }
    if (e.key === 'ArrowRight') { live = false; scrub.value = String(Math.min(Number(scrub.max), current + 1)); loadSeq(scrub.value); }
    if (e.key.toLowerCase() === 'l') { live = true; if (latest) draw(latest, false); }
  });

  setInterval(function () { if (latest) draw(latest, false); }, 1000);
  connect();
})();
</script>
</body>
</html>
`;
