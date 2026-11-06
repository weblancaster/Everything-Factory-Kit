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
    header { display:flex; justify-content:space-between; align-items:center; padding:12px 16px; border-bottom:1px solid var(--line); }
    .wrap { display:grid; grid-template-columns:1fr 320px; gap:12px; padding:12px; }
    .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:10px; }
    svg { width:100%; height:auto; display:block; border:1px solid var(--line); border-radius:10px; background:#0f1320; }
    .pill { border:1px solid var(--line); border-radius:999px; padding:2px 8px; color:var(--muted); }
    section h2 { margin:0 0 8px; font-size:14px; }
    ul { margin:0; padding-left:18px; }
    .timeline { margin-top:12px; }
    .mono { font-variant-numeric: tabular-nums; }
    .error { background:#3a1118; color:#ffd7dc; padding:8px 12px; display:none; }
  </style>
</head>
<body>
  <header>
    <div><strong id="factory">efk</strong> <span class="pill" id="mode">Live</span></div>
    <div class="mono" id="fresh">Last event: never</div>
  </header>
  <div id="err" class="error"></div>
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
      <section class="card" aria-label="Needs you"><h2>Needs you</h2><ul id="needs"></ul></section>
      <section class="card" aria-label="Stats"><h2>Stats</h2><div id="stats"></div></section>
    </aside>
  </div>
<script>
(function () {
  function byId(id) { return document.getElementById(id); }
  var svg = byId('canvas');
  var fresh = byId('fresh');
  var timeline = byId('timeline');
  var nowList = byId('now');
  var needsList = byId('needs');
  var stats = byId('stats');
  var scrub = byId('scrub');
  var err = byId('err');
  var latest = null;
  var live = true;
  var es = null;

  function setError(msg) { err.textContent = msg; err.style.display = msg ? 'block' : 'none'; }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] || c;
    });
  }

  function pos(p) {
    if (p.at === 'stage_inbox') {
      var x = { PLAN: 120, PRODUCE: 420, VERIFY: 720, RELEASE: 1020 }[p.stage] || 120;
      return [x, 70];
    }
    if (p.at === 'gate') return [p.gate === 'approve_plan' ? 270 : 870, 160];
    if (p.at === 'shipped') return [1150, 260];
    return [420, 180];
  }

  function render(v, animate) {
    latest = v;
    byId('factory').textContent = v.factory;
    byId('mode').textContent = live ? 'Live' : 'Replay';
    scrub.max = String(Math.max(1, v.seq));
    if (live) scrub.value = String(Math.max(1, v.seq));

    var nowMs = Date.now();
    fresh.textContent = v.last_event_ts ? ('Last event: ' + Math.floor((nowMs - Date.parse(v.last_event_ts)) / 1000) + 's ago') : 'Last event: never';
    timeline.innerHTML = v.timeline.map(function (t) { return '<li class="mono">#' + t.seq + ' ' + esc(t.label) + '</li>'; }).join('');
    needsList.innerHTML = v.needs_you.map(function (n) { return '<li>' + esc(n.command) + '</li>'; }).join('') || '<li>None</li>';
    var active = v.tokens.filter(function (t) { return t.status === 'claimed' || t.status === 'submitted'; });
    nowList.innerHTML = active.map(function (t) { return '<li>' + esc(t.task_id) + ' (' + esc(t.status) + ')</li>'; }).join('') || '<li>Idle</li>';
    stats.textContent = 'Shipped: ' + v.stats.shipped + ' • First pass: ' + (v.stats.first_pass_rate == null ? 'n/a' : v.stats.first_pass_rate);

    var gateApprove = v.gates.find(function (g) { return g.id === 'approve_plan'; });
    var gateRelease = v.gates.find(function (g) { return g.id === 'founder_release'; });
    var glowA = gateApprove && gateApprove.waiting.length ? 'var(--human)' : 'var(--line)';
    var glowR = gateRelease && gateRelease.waiting.length ? 'var(--human)' : 'var(--line)';
    var tokenEls = v.tokens.map(function (t) {
      var p = pos(t.pos);
      return '<g aria-label="' + esc(t.task_id) + ' ' + esc(t.status) + '"><circle cx="' + p[0] + '" cy="' + p[1] + '" r="10" fill="var(--card)" stroke="var(--text)"/><text x="' + (p[0] + 14) + '" y="' + (p[1] + 4) + '" font-size="12">' + esc(t.task_id) + '</text></g>';
    }).join('');

    svg.innerHTML = '<text x="120" y="40" fill="var(--muted)">PLAN</text>' +
      '<text x="420" y="40" fill="var(--muted)">PRODUCE</text>' +
      '<text x="720" y="40" fill="var(--muted)">VERIFY</text>' +
      '<text x="1020" y="40" fill="var(--muted)">RELEASE</text>' +
      '<path d="M120 160 C220 160,320 160,420 160" stroke="var(--line)" fill="none"/>' +
      '<path d="M420 160 C520 160,620 160,720 160" stroke="var(--line)" fill="none"/>' +
      '<path d="M720 160 C820 160,920 160,1020 160" stroke="var(--line)" fill="none"/>' +
      '<rect x="260" y="150" width="20" height="20" transform="rotate(45 270 160)" fill="none" stroke="' + glowA + '" />' +
      '<rect x="860" y="150" width="20" height="20" transform="rotate(45 870 160)" fill="none" stroke="' + glowR + '" />' + tokenEls;
    if (animate && window.matchMedia('(prefers-reduced-motion: reduce)').matches === false) {
      svg.animate([{ opacity: 0.8 }, { opacity: 1 }], { duration: 150, easing: 'ease-out' });
    }
  }

  function loadSeq(n) {
    fetch('/api/view?seq=' + n).then(function (r) { if (!r.ok) return null; return r.json(); }).then(function (v) { if (v) render(v, false); });
  }

  function connect() {
    if (es) es.close();
    es = new EventSource('/api/stream');
    es.addEventListener('view', function (ev) {
      var v = JSON.parse(ev.data);
      if (!live) { scrub.max = String(Math.max(1, v.seq)); return; }
      setError('');
      render(v, true);
    });
    es.addEventListener('error', function (ev) {
      try {
        var d = JSON.parse(ev.data);
        setError('Event log unreadable: ' + d.message);
      } catch (_e) {
        setError('Stream error');
      }
    });
  }

  scrub.addEventListener('input', function () { live = false; loadSeq(scrub.value); });
  window.addEventListener('keydown', function (e) {
    if (!latest) return;
    var current = Number(scrub.value);
    if (e.key === 'ArrowLeft') { live = false; current = Math.max(1, current - 1); scrub.value = String(current); loadSeq(current); }
    if (e.key === 'ArrowRight') { live = false; current = Math.min(Number(scrub.max), current + 1); scrub.value = String(current); loadSeq(current); }
    if (e.key.toLowerCase() === 'l') { live = true; }
  });

  connect();
})();
</script>
</body>
</html>
`;
