export const PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>EFK Watch</title>
  <style>
    :root { --bg:#0b0d12; --card:#141824; --line:#2a3142; --text:#e6e9ef; --muted:#8b93a7; --ok:#3ddc97; --warn:#f5b14c; --bad:#ff5d6c; --human:#9b8cff; }
    * { box-sizing: border-box; }
    body { margin:0; background:var(--bg); color:var(--text); font-family:ui-sans-serif,system-ui; font-variant-numeric:tabular-nums; }
    header { padding:12px 16px; border-bottom:1px solid var(--line); display:flex; gap:10px; align-items:center; }
    main { display:grid; grid-template-columns:1fr 320px; gap:12px; padding:12px; }
    .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:10px; }
    #timeline { margin-top:12px; }
    h2 { margin:0 0 8px; font-size:13px; color:var(--muted); text-transform:uppercase; letter-spacing:.04em; }
    ul { margin:0; padding-left:16px; }
    .pill { border:1px solid var(--line); border-radius:999px; padding:3px 8px; }
    .muted { color:var(--muted); }
    .err { display:none; margin:8px 12px 0; padding:8px 10px; border-radius:8px; border:1px solid #7a2632; background:#3a1018; color:#ffd6dc; }
    .pulse { animation:pulse 1s ease-in-out infinite; }
    @keyframes pulse { 0%{opacity:.55}50%{opacity:1}100%{opacity:.55} }
    @media (prefers-reduced-motion: reduce){ .pulse{animation:none;} }
    .heartbeat { width:10px; height:10px; border-radius:999px; background:var(--ok); opacity:.2; display:inline-block; }
    .heartbeat.on { opacity:1; }
    code { background:#111521; padding:2px 5px; border-radius:6px; }
  </style>
</head>
<body>
  <header>
    <strong id="factory">factory</strong>
    <span id="mode" class="pill">Live</span>
    <span id="age" class="muted">Last event —</span>
    <span id="beat" class="heartbeat" aria-hidden="true"></span>
    <button id="live" type="button">Live</button>
  </header>
  <div id="error" class="err" role="status"></div>
  <main>
    <div>
      <section class="card" aria-label="Pipeline canvas">
        <svg id="canvas" viewBox="0 0 1200 560" width="100%" height="560" aria-label="Factory pipeline"></svg>
      </section>
      <section id="timeline" class="card" aria-label="Timeline">
        <input id="scrub" type="range" min="1" max="1" value="1" style="width:100%" />
        <ul id="events"></ul>
      </section>
    </div>
    <aside>
      <section class="card" aria-label="Now"><h2>Now</h2><div id="now" class="muted">No active runs</div></section>
      <section class="card" aria-label="Needs you"><h2>Needs you</h2><div id="needs" class="muted">Nothing waiting</div></section>
      <section class="card" aria-label="Stats"><h2>Stats</h2><div id="stats" class="muted">—</div></section>
    </aside>
  </main>
<script>
(() => {
  const byId = (id) => document.getElementById(id);
  const svg = byId('canvas');
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const cols = { PLAN:120, PRODUCE:420, VERIFY:720, RELEASE:1020, SHIPPED:1150, GATE_APPROVE:270, GATE_FOUNDER:870 };
  const stageY = 70;
  const cardY0 = 120;
  const cardGap = 88;
  const rolePos = new Map();
  const tokenEls = new Map();
  const activityByRun = new Map();
  let replay = false;
  let maxSeq = 1;
  let es;
  let lastView = null;

  function el(name, attrs = {}) {
    const n = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [k,v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    return n;
  }

  function ageText(ts) {
    if (!ts) return 'Last event —';
    const s = Math.max(0, Math.floor((Date.now() - Date.parse(ts)) / 1000));
    if (s < 60) return 'Last event ' + s + 's ago';
    return 'Last event ' + Math.floor(s / 60) + 'm ago';
  }

  function baseLayout(view) {
    svg.innerHTML = '';
    rolePos.clear();
    svg.append(el('rect', { x:1, y:1, width:1198, height:558, fill:'none', stroke:'var(--line)' }));

    const gates = [
      { id:'approve_plan', x:cols.GATE_APPROVE, y:250, label:'Approve plan' },
      { id:'founder_release', x:cols.GATE_FOUNDER, y:250, label:'Founder release' },
    ];

    for (const stage of view.stages) {
      const x = cols[stage.id];
      svg.append(el('text', { x, y:36, fill:'var(--muted)', 'text-anchor':'middle', 'font-size':14 }));
      svg.lastChild.textContent = stage.id;
      svg.append(el('rect', { x:x-56, y:stageY-16, width:112, height:30, rx:8, fill:'none', stroke:'var(--line)' }));
      svg.append(el('text', { x, y:stageY+4, fill:'var(--text)', 'font-size':12, 'text-anchor':'middle' }));
      svg.lastChild.textContent = 'inbox';
      stage.roles.forEach((r, i) => {
        const y = cardY0 + i * cardGap;
        rolePos.set(r.id, { x, y });
        svg.append(el('rect', { x:x-100, y:y-22, width:200, height:64, rx:10, fill:'none', stroke:'var(--line)' }));
        const title = [r.id, r.adapter || 'manual', r.model || '—'].join(' · ');
        svg.append(el('text', { x:x-90, y:y+2, fill:'var(--text)', 'font-size':11 }));
        svg.lastChild.textContent = title;
      });
    }

    for (const g of gates) {
      const d = 'M ' + g.x + ' ' + (g.y - 22) + ' L ' + (g.x + 22) + ' ' + g.y + ' L ' + g.x + ' ' + (g.y + 22) + ' L ' + (g.x - 22) + ' ' + g.y + ' Z';
      svg.append(el('path', { d, fill:'none', stroke:'var(--human)' }));
      svg.append(el('text', { x:g.x, y:g.y+38, fill:'var(--human)', 'font-size':11, 'text-anchor':'middle' }));
      svg.lastChild.textContent = g.label;
    }

    svg.append(el('line', { x1:cols.VERIFY+110, y1:210, x2:cols.PRODUCE-110, y2:210, stroke:'var(--line)', 'stroke-dasharray':'5 5' }));
  }

  function posXY(pos) {
    if (pos.at === 'stage_inbox') return { x: cols[pos.stage], y: stageY };
    if (pos.at === 'role') return rolePos.get(pos.role) || { x: cols.PRODUCE, y: cardY0 };
    if (pos.at === 'gate') return pos.gate === 'approve_plan' ? { x: cols.GATE_APPROVE, y:250 } : { x: cols.GATE_FOUNDER, y:250 };
    return { x: cols.SHIPPED, y:110 };
  }

  function tokenGlyph(status) {
    if (status === 'released' || status === 'verified_pass') return '✓';
    if (status === 'blocked' || status === 'verified_fail') return '✕';
    if (status === 'blocked_founder') return '!';
    return '⏳';
  }

  function renderTokens(view, animate) {
    for (const t of view.tokens) {
      const id = t.task_id;
      const p = posXY(t.pos);
      let g = tokenEls.get(id);
      const label = id + ' ' + t.status;
      if (!g) {
        g = el('g', { 'aria-label': label });
        g.append(el('circle', { r:11, fill:'var(--ok)' }));
        g.append(el('text', { y:4, 'text-anchor':'middle', fill:'#08120e', 'font-size':11 }));
        g.lastChild.textContent = tokenGlyph(t.status);
        tokenEls.set(id, g);
        svg.append(g);
        g.setAttribute('transform', 'translate(' + p.x + ' ' + p.y + ')');
        g.style.opacity = '0';
        g.animate([{ opacity:0 }, { opacity:1 }], { duration: reduceMotion ? 0 : 240, fill:'forwards' });
      } else {
        g.setAttribute('aria-label', label);
        g.lastChild.textContent = tokenGlyph(t.status);
        if (animate && !reduceMotion) {
          const from = g.getAttribute('transform') || ('translate(' + p.x + ' ' + p.y + ')');
          const to = 'translate(' + p.x + ' ' + p.y + ')';
          g.animate([{ transform: from }, { transform: to }], { duration: 900, easing:'ease-in-out', fill:'forwards' });
        }
        g.setAttribute('transform', 'translate(' + p.x + ' ' + p.y + ')');
      }
      g.classList.toggle('pulse', t.status === 'claimed');
    }

    for (const [id, g] of tokenEls.entries()) {
      if (view.tokens.some((t) => t.task_id === id)) continue;
      g.remove();
      tokenEls.delete(id);
    }
  }

  function renderSide(view) {
    const active = view.tokens.filter((t) => t.status === 'claimed' || t.status === 'submitted');
    byId('now').innerHTML = active.length
      ? active.map((t) => {
          const run = t.task_id + '-a' + t.attempt;
          const lines = activityByRun.get(run) || [];
          const quiet = lines.length ? '' : '<div class="muted">Quiet for 2m</div>';
          return '<div><strong>' + run + '</strong><div class="muted">' + lines.slice(-3).join('<br/>') + '</div>' + quiet + '</div>';
        }).join('<hr style="border-color:var(--line);opacity:.4"/>')
      : '<span class="muted">No active runs</span>';

    byId('needs').innerHTML = view.needs_you.length
      ? view.needs_you.map((n) => '<div><code>' + n.command + '</code></div>').join('')
      : '<span class="muted">Nothing waiting</span>';

    byId('stats').textContent = [
      'shipped ' + view.stats.shipped,
      'build median ' + (view.stats.median_build_ms ?? '—'),
      'verify median ' + (view.stats.median_verify_ms ?? '—'),
      'first-pass ' + (view.stats.first_pass_rate ?? '—'),
    ].join(' · ');
  }

  function renderTimeline(view) {
    byId('events').innerHTML = view.timeline.map((e) => '<li>#' + e.seq + ' ' + e.label + '</li>').join('');
  }

  function render(view, animate = true) {
    byId('factory').textContent = view.factory;
    byId('age').textContent = ageText(view.last_event_ts);
    byId('mode').textContent = replay ? 'Replay' : 'Live';
    maxSeq = Math.max(maxSeq, view.seq || 1);
    byId('scrub').max = String(maxSeq);
    if (!replay) byId('scrub').value = String(view.seq || 1);

    baseLayout(view);
    renderTokens(view, animate && !!lastView && !view.reset);
    renderTimeline(view);
    renderSide(view);
    lastView = view;
  }

  async function fetchSeq(seq) {
    const res = await fetch('/api/view?seq=' + seq);
    if (!res.ok) return;
    render(await res.json(), false);
  }

  function beat() {
    const dot = byId('beat');
    dot.classList.add('on');
    setTimeout(() => dot.classList.remove('on'), 180);
  }

  function connect() {
    if (es) es.close();
    es = new EventSource('/api/stream');
    es.addEventListener('view', (ev) => {
      const view = JSON.parse(ev.data);
      if (replay) {
        maxSeq = Math.max(maxSeq, view.seq || 1);
        byId('scrub').max = String(maxSeq);
        return;
      }
      render(view, true);
    });
    es.addEventListener('activity', (ev) => {
      beat();
      const a = JSON.parse(ev.data);
      const arr = activityByRun.get(a.run_id) || [];
      arr.push(a.line);
      while (arr.length > 3) arr.shift();
      activityByRun.set(a.run_id, arr);
      if (lastView) renderSide(lastView);
    });
    es.addEventListener('error', (ev) => {
      const el = byId('error');
      el.style.display = 'block';
      try { const d = JSON.parse(ev.data); el.textContent = 'Event log unreadable: ' + d.message; }
      catch { el.textContent = 'Event log unreadable'; }
    });
  }

  byId('scrub').addEventListener('input', async (e) => { replay = true; await fetchSeq(e.target.value); });
  byId('scrub').addEventListener('change', async (e) => { await fetchSeq(e.target.value); });
  byId('live').addEventListener('click', () => { replay = false; connect(); });
  window.addEventListener('keydown', async (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    replay = true;
    const s = byId('scrub');
    const next = Math.min(maxSeq, Math.max(1, Number(s.value) + (e.key === 'ArrowRight' ? 1 : -1)));
    s.value = String(next);
    await fetchSeq(next);
  });

  connect();
  setInterval(() => {
    if (!lastView) return;
    byId('age').textContent = ageText(lastView.last_event_ts);
  }, 1000);
})();
</script>
</body>
</html>
`;
