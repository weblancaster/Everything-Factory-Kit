(function () {
  if (typeof document === "undefined") return;
  var R = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  var DPR = Math.min(2, (typeof devicePixelRatio === "number" && devicePixelRatio) || 1);

  /* ambient background: caustic light pools + dust */
  var bg = document.getElementById("atmos");
  var bx = bg && bg.getContext ? bg.getContext("2d") : null;
  if (bx) {
    var cw = 96, ch = 54;
    var low = document.createElement("canvas");
    low.width = cw; low.height = ch;
    var lx = low.getContext("2d");
    var img = lx ? lx.createImageData(cw, ch) : null;
    var W = 0, H = 0, dust = [];
    var size = function () {
      W = innerWidth; H = innerHeight;
      bg.width = Math.round(W * DPR); bg.height = Math.round(H * DPR);
      var n = Math.min(120, Math.round(W * H / 12000));
      dust = [];
      for (var i = 0; i < n; i++) dust.push({ x: Math.random() * W, y: Math.random() * H, r: Math.random() * 1.3 + 0.3, v: Math.random() * 0.25 + 0.05, a: Math.random() * 0.5 + 0.1, p: Math.random() * 6.28 });
    };
    var caustic = function (t) {
      if (!img || !lx) return;
      var d = img.data, k = 0;
      for (var y = 0; y < ch; y++) {
        for (var x = 0; x < cw; x++) {
          var u = x / cw * 7, v = y / ch * 4;
          var s = Math.sin(u + t * 0.31 + Math.sin(v * 1.7 + t * 0.23)) + Math.sin(v * 1.3 - t * 0.27 + Math.sin(u * 0.9 - t * 0.19)) + Math.sin((u + v) * 0.8 + t * 0.17);
          var c = Math.pow(Math.max(0, 1 - Math.abs(s) * 0.9), 3);
          var fx = x / cw - 0.72, fy = y / ch - 0.28;
          var pool = Math.max(0, 1 - Math.sqrt(fx * fx * 1.4 + fy * fy * 2.2) * 1.5);
          var e = c * (0.25 + pool * 0.75) * 0.55 + pool * 0.1;
          d[k++] = 5 + 212 * e; d[k++] = 6 + 138 * e; d[k++] = 8 + 46 * e; d[k++] = 255;
        }
      }
      lx.putImageData(img, 0, 0);
    };
    var frame = function (t) {
      t = t / 1000;
      caustic(t);
      bx.setTransform(1, 0, 0, 1, 0, 0);
      bx.imageSmoothingEnabled = true;
      bx.filter = "blur(" + Math.round(6 * DPR) + "px)";
      bx.drawImage(low, 0, 0, bg.width, bg.height);
      bx.filter = "none";
      bx.setTransform(DPR, 0, 0, DPR, 0, 0);
      var g = bx.createLinearGradient(0, 0, 0, H);
      g.addColorStop(0, "rgba(5,6,8,0.15)"); g.addColorStop(1, "rgba(5,6,8,0.8)");
      bx.fillStyle = g; bx.fillRect(0, 0, W, H);
      for (var i = 0; i < dust.length; i++) {
        var p = dust[i];
        if (!R) { p.y -= p.v * 0.4; p.x += Math.sin(t * 0.3 + p.p) * 0.15; if (p.y < -4) { p.y = H + 4; p.x = Math.random() * W; } }
        bx.fillStyle = "rgba(228,223,211," + (p.a * (0.6 + 0.4 * Math.sin(t + p.p))).toFixed(3) + ")";
        bx.fillRect(p.x, p.y, p.r, p.r);
      }
    };
    size();
    addEventListener("resize", function () { size(); if (R) frame(9000); });
    if (R) frame(9000);
    else {
      var run = function (t) { if (!document.hidden) frame(t); requestAnimationFrame(run); };
      requestAnimationFrame(run);
    }
  }

  /* cortical stack visualizer */
  var sc = document.getElementById("stack");
  var sx = sc && sc.getContext ? sc.getContext("2d") : null;
  if (sx) {
    var S = 520;
    sc.width = S * DPR; sc.height = S * DPR;
    var ry = 0.6, rx = -0.35, drag = null;
    var segs = 7, sides = 14, rings = [];
    for (var s = 0; s <= segs * 2; s++) {
      var yy = -1.35 + s * (2.7 / (segs * 2));
      var rad = s % 2 ? 0.34 : 0.46 - Math.abs(s - segs) * 0.012;
      var ring = [];
      for (var j = 0; j < sides; j++) { var a = j / sides * 6.283; ring.push([Math.cos(a) * rad, yy, Math.sin(a) * rad]); }
      rings.push(ring);
    }
    var proj = function (p) {
      var x = p[0] * Math.cos(ry) - p[2] * Math.sin(ry), z = p[0] * Math.sin(ry) + p[2] * Math.cos(ry);
      var y = p[1] * Math.cos(rx) - z * Math.sin(rx); z = p[1] * Math.sin(rx) + z * Math.cos(rx);
      var f = 3.2 / (3.2 + z);
      return [S / 2 + x * f * 150, S / 2 + y * f * 150, z];
    };
    var tt = 0;
    var draw = function () {
      sx.setTransform(DPR, 0, 0, DPR, 0, 0);
      sx.clearRect(0, 0, S, S);
      sx.lineWidth = 0.8;
      var P = rings.map(function (r) { return r.map(proj); });
      for (var i = 0; i < P.length; i++) {
        for (var j = 0; j < sides; j++) {
          var a = P[i][j], b = P[i][(j + 1) % sides];
          var al = 0.25 + 0.6 * (1 - (a[2] + 0.6) / 1.2);
          var lit = R ? 0 : Math.max(0, 1 - Math.abs(((tt * 3) % (P.length + 4)) - i) / 1.5);
          if (lit > 0 && !(i % 2)) { sx.lineWidth = 0.8 + lit * 1.2; al = Math.min(1, al + lit * 0.6); } else sx.lineWidth = 0.8;
          sx.strokeStyle = i % 2 ? "rgba(228,223,211," + (al * 0.5).toFixed(2) + ")" : "rgba(217,144,54," + al.toFixed(2) + ")";
          sx.beginPath(); sx.moveTo(a[0], a[1]); sx.lineTo(b[0], b[1]);
          if (i + 1 < P.length) { var c = P[i + 1][j]; sx.moveTo(a[0], a[1]); sx.lineTo(c[0], c[1]); }
          sx.stroke();
        }
      }
      var top = proj([0, -1.7, 0]), bot = proj([0, 1.7, 0]);
      sx.strokeStyle = "rgba(217,144,54,0.5)";
      sx.beginPath(); sx.moveTo(top[0], top[1]); sx.lineTo(bot[0], bot[1]); sx.stroke();
      if (!R) for (var q = 0; q < 3; q++) {
        var ph = ((tt * 0.45 + q / 3) % 1), pp = proj([0, 1.7 - ph * 3.4, 0]);
        sx.fillStyle = "rgba(217,144,54," + (0.9 * Math.sin(ph * 3.14)).toFixed(2) + ")";
        sx.fillRect(pp[0] - 2.5, pp[1] - 2.5, 5, 5);
        sx.strokeStyle = "rgba(228,223,211," + (0.35 * Math.sin(ph * 3.14)).toFixed(2) + ")";
        sx.strokeRect(pp[0] - 6, pp[1] - 6, 12, 12);
      }
      sx.fillStyle = "rgba(228,223,211,0.72)";
      sx.font = "10px ui-monospace, Menlo, monospace";
      sx.fillText("ROT " + ((ry * 57.3) % 360).toFixed(1) + "\u00b0", 16, S - 18);
      sx.fillText("TILT " + (rx * 57.3).toFixed(1) + "\u00b0", S - 110, S - 18);
    };
    sc.addEventListener("pointerdown", function (e) { drag = [e.clientX, e.clientY]; if (sc.setPointerCapture) sc.setPointerCapture(e.pointerId); });
    sc.addEventListener("pointermove", function (e) {
      if (!drag) return;
      ry += (e.clientX - drag[0]) * 0.01; rx = Math.max(-1.2, Math.min(1.2, rx + (e.clientY - drag[1]) * 0.01));
      drag = [e.clientX, e.clientY]; draw();
    });
    var up = function () { drag = null; };
    sc.addEventListener("pointerup", up); sc.addEventListener("pointercancel", up);
    sc.addEventListener("keydown", function (e) {
      var k = { ArrowLeft: [0, -0.15], ArrowRight: [0, 0.15], ArrowUp: [-0.12, 0], ArrowDown: [0.12, 0] }[e.key];
      if (!k) return;
      e.preventDefault();
      rx = Math.max(-1.2, Math.min(1.2, rx + k[0])); ry += k[1]; draw();
    });
    draw();
    if (!R) {
      var spin = function (t) { if (!document.hidden) { tt = t / 1000; if (!drag) ry += 0.006; draw(); } requestAnimationFrame(spin); };
      requestAnimationFrame(spin);
    }
  }


  /* hero factory: pure line simulation (DOM-free, exported for tests) */
  var ST = [-9, -3, 3, 9], HOLD = [0.5, 0.9, 1.2, 1.6], LX0 = -14, LX1 = 15, SP = 2.2, CAP = 8;
  /* iso projection shared with the canvas; return lane sits LANE units behind the belt so cubes never overlap on screen */
  var ISO_C = Math.cos(Math.PI / 6), ISO_U = 12.5, BELT_Y = 6, LANE = 3.2;
  var screenOf = function (c) { var y = BELT_Y + c.lane * LANE; return [(c.x - y) * ISO_C * ISO_U, (c.x + y) * 0.5 * ISO_U - 1.5 * ISO_U]; };
  var createLine = function (rng) {
    var cubes = [];
    for (var i = 0; i < CAP; i++) cubes.push({ on: false, x: 0, lane: 0, k: 0, st: 0, wait: 0, fl: 0, ok: 0, a: 1 });
    return { cubes: cubes, rng: rng, next: 0.2, shipped: 0, rejected: 0, active: 0, SP: SP, CAP: CAP };
  };
  var clearAt = function (L, lane, x, self) {
    for (var i = 0; i < L.cubes.length; i++) { var o = L.cubes[i]; if (o.on && o !== self && o.lane === lane && Math.abs(o.x - x) < SP) return false; }
    return true;
  };
  /* st: 0 move, 1 held at station k, 2 return lane, 3 waiting to merge */
  var step = function (L, dt) {
    var cs = L.cubes, i, j, c, o, n = 0, merging = false;
    for (i = 0; i < cs.length; i++) if (cs[i].on && cs[i].st === 3) merging = true;
    for (i = 0; i < cs.length; i++) {
      c = cs[i];
      if (!c.on) continue;
      if (c.fl > 0) c.fl = Math.max(0, c.fl - dt);
      if (c.st === 0) {
        var lim = c.x + dt * 2.6;
        for (j = 0; j < cs.length; j++) { o = cs[j]; if (o.on && o !== c && o.lane === 0 && o.x >= c.x && o.x - SP < lim) lim = o.x - SP; }
        if (merging && c.x < ST[1] - SP && lim > ST[1] - SP) lim = ST[1] - SP;
        if (c.k < 4 && lim >= ST[c.k]) { lim = ST[c.k]; c.st = 1; c.wait = HOLD[c.k] * (0.8 + L.rng() * 0.4); }
        if (lim > c.x) c.x = lim;
        if (c.x > LX1) { c.a -= dt * 1.4; if (c.a <= 0) c.on = false; }
      } else if (c.st === 1) {
        c.wait -= dt;
        if (c.k === 3 && c.wait < 0.8) c.ok = 1;
        if (c.wait <= 0) {
          if (c.k === 2 && L.rng() < 0.2) {
            if (clearAt(L, 1, ST[2], c)) { c.lane = 1; c.st = 2; c.fl = 0.9; L.rejected++; }
            else c.wait = 0.1;
            continue;
          }
          if (c.k === 3) { c.ok = 0; L.shipped++; }
          c.k++; c.st = 0;
        }
      } else if (c.st === 2) {
        if (c.fl > 0) continue;
        var lo = c.x - dt * 3.2;
        for (j = 0; j < cs.length; j++) { o = cs[j]; if (o.on && o !== c && o.lane === 1 && o.x <= c.x && o.x + SP > lo) lo = o.x + SP; }
        if (lo <= ST[1]) { lo = ST[1]; c.st = 3; }
        if (lo < c.x) c.x = lo;
      } else if (c.st === 3) {
        if (clearAt(L, 0, ST[1], c)) { c.lane = 0; c.k = 1; c.st = 1; c.wait = HOLD[1]; }
      }
    }
    for (i = 0; i < cs.length; i++) if (cs[i].on) n++;
    L.next -= dt;
    if (L.next <= 0 && n < CAP && clearAt(L, 0, LX0, null)) {
      for (i = 0; i < cs.length; i++) if (!cs[i].on) {
        c = cs[i]; c.on = true; c.x = LX0; c.lane = 0; c.k = 0; c.st = 0; c.wait = 0; c.fl = 0; c.ok = 0; c.a = 1; n++;
        L.next = 1.2 + L.rng() * 0.6; break;
      }
    }
    L.active = n;
  };
  globalThis.__efFactory = { createLine: createLine, step: step, screenOf: screenOf, CUBE_PX: 2 * ISO_C * ISO_U };

  /* hero factory: isometric wireframe plant */
  var fc = document.getElementById("factory");
  var fx = fc && fc.getContext ? fc.getContext("2d") : null;
  if (fx) {
    var FW = 560, FH = 460;
    fc.width = FW * DPR; fc.height = FH * DPR;
    var AM = "217,144,54", BO = "228,223,211";
    var C30 = ISO_C, S30 = 0.5, U = ISO_U;
    var P2 = [0, 0];
    var iso = function (x, y, z) { P2[0] = FW * 0.5 + (x - y) * C30 * U; P2[1] = FH * 0.56 + (x + y) * S30 * U - z * U; return P2; };
    var seg = function (x1, y1, z1, x2, y2, z2) { var p = iso(x1, y1, z1); fx.moveTo(p[0], p[1]); p = iso(x2, y2, z2); fx.lineTo(p[0], p[1]); };
    var line = function (pts, col, w) {
      fx.strokeStyle = col; fx.lineWidth = w || 1; fx.beginPath();
      for (var i = 0; i < pts.length; i++) { var p = iso(pts[i][0], pts[i][1], pts[i][2]); if (i) fx.lineTo(p[0], p[1]); else fx.moveTo(p[0], p[1]); }
      fx.stroke();
    };
    var box = function (x, y, z, w, d, h, col, lw) {
      var X = x + w, Y = y + d, Z = z + h;
      fx.strokeStyle = col; fx.lineWidth = lw || 1; fx.beginPath();
      seg(x, y, z, X, y, z); seg(X, y, z, X, Y, z); seg(X, Y, z, x, Y, z); seg(x, Y, z, x, y, z);
      seg(x, y, Z, X, y, Z); seg(X, y, Z, X, Y, Z); seg(X, Y, Z, x, Y, Z); seg(x, Y, Z, x, y, Z);
      seg(x, y, z, x, y, Z); seg(X, y, z, X, y, Z); seg(X, Y, z, X, Y, Z); seg(x, Y, z, x, Y, Z);
      fx.stroke();
    };
    var label = function (txt, x, y, z, col) {
      var p = iso(x, y, z); fx.fillStyle = col; fx.font = "10px ui-monospace, Menlo, monospace";
      fx.fillText(txt, p[0] - txt.length * 3.1, p[1]);
    };
    /* conveyor runs along +x at y=6; gates at x positions */
    var GATES = [["PLAN", -9], ["BUILD", -3], ["CHECK", 3], ["SHIP", 9]];
    var X0 = LX0, X1 = LX1, BY = BELT_Y;
    var smoke = [];
    for (var m = 0; m < 40; m++) smoke.push({ p: Math.random(), o: Math.random() * 6.28, s: 0.6 + Math.random() * 0.8 });
    var seed = 7;
    var FL = createLine(function () { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; });
    var ftime = 0;
    var drawCube = function (c) {
      var yy = BY + c.lane * LANE;
      var hot = c.fl > 0 && Math.floor(c.fl * 8) % 2 === 0;
      var al = c.a < 1 ? Math.max(0, c.a) : 1;
      box(c.x - 0.5, yy - 0.5, 1, 1, 1, 1, hot ? "rgba(" + AM + "," + al + ")" : "rgba(" + BO + "," + (0.9 * al).toFixed(2) + ")", hot ? 1.6 : 1);
      if (c.st === 1 && c.k === 2) {
        var sweep = 1.1 + (1 - c.wait / 1.2) * 1.4;
        if (sweep > 2.5) sweep = 2.5; if (sweep < 1.1) sweep = 1.1;
        line([[3 - 0.2, BY - 1.6, sweep], [3 - 0.2, BY + 1.6, sweep]], "rgba(" + AM + ",0.95)", 1.6);
        line([[3, BY - 1.6, 5.2], [c.x, yy, sweep]], "rgba(" + AM + ",0.25)");
      }
    };
    var drawPlant = function (t) {
      fx.setTransform(DPR, 0, 0, DPR, 0, 0);
      fx.clearRect(0, 0, FW, FH);
      var hair = "rgba(" + BO + ",0.22)", bone = "rgba(" + BO + ",0.55)";
      for (var g = -16; g <= 16; g += 4) { line([[g, -12, 0], [g, 12, 0]], "rgba(" + BO + ",0.06)"); line([[-16, g * 0.75, 0], [16, g * 0.75, 0]], "rgba(" + BO + ",0.06)"); }
      box(-12, -9, 0, 22, 9, 5, bone, 1);
      box(-9, -8, 5, 15, 7, 4, bone, 1);
      box(-6, -7, 9, 8, 5, 4, "rgba(" + AM + ",0.75)", 1);
      for (var w = -11; w < 10; w += 2) line([[w, 0, 1.2], [w, 0, 3.8]], "rgba(" + BO + ",0.16)");
      box(6, -7, 5, 2.4, 2.4, 11, "rgba(" + AM + ",0.85)", 1);
      for (var r = 7; r < 16; r += 3) line([[6, -4.6, r], [8.4, -4.6, r], [8.4, -7, r]], "rgba(" + AM + ",0.3)");
      for (var k = 0; k < smoke.length; k++) {
        var sm = smoke[k], ph = (sm.p + t * 0.06 * sm.s) % 1;
        var sp = iso(7.2 + Math.sin(ph * 4 + sm.o) * ph * 2 - ph * 3, -5.8 - ph * 2, 16 + ph * 9);
        var al = Math.min(1, (1 - ph) * 1.1);
        fx.fillStyle = k % 3 ? "rgba(" + AM + "," + al.toFixed(2) + ")" : "rgba(" + BO + "," + (al * 0.6).toFixed(2) + ")";
        var sz = 2 + ph * 3; fx.fillRect(sp[0] - sz / 2, sp[1] - sz / 2, sz, sz);
      }
      line([[X0, BY - 1, 1], [X1, BY - 1, 1]], bone, 1);
      line([[X0, BY + 1, 1], [X1, BY + 1, 1]], bone, 1);
      line([[X0, BY - 1, 0], [X0, BY - 1, 1]], hair); line([[X1, BY + 1, 0], [X1, BY + 1, 1]], hair);
      var off = (t * 2) % 1.5;
      for (var s2 = X0 + off; s2 < X1; s2 += 1.5) line([[s2, BY - 1, 1], [s2, BY + 1, 1]], "rgba(" + BO + ",0.14)");
      line([[3, BY + LANE, 1], [-3, BY + LANE, 1]], "rgba(" + AM + ",0.35)");
      line([[3, BY + 1, 1], [3, BY + LANE + 0.6, 1]], "rgba(" + AM + ",0.35)");
      line([[-3, BY + 1, 1], [-3, BY + LANE + 0.6, 1]], "rgba(" + AM + ",0.35)");
      label("RETURN", -1.5, BY + LANE + 2.4, 1, "rgba(" + AM + ",0.8)");
      for (var q = 0; q < GATES.length; q++) {
        var gx = GATES[q][1];
        line([[gx, BY - 1.6, 1], [gx, BY - 1.6, 5.2], [gx, BY + 1.6, 5.2], [gx, BY + 1.6, 1]], "rgba(" + AM + ",0.9)", 1.1);
        label(GATES[q][0], gx, BY + 1.6, 6.4, "rgba(" + BO + ",0.85)");
      }
      /* return lane first (behind), then main lane */
      var cs = FL.cubes, on = false, i;
      for (i = 0; i < cs.length; i++) if (cs[i].on && cs[i].lane === 1) drawCube(cs[i]);
      for (i = 0; i < cs.length; i++) if (cs[i].on && cs[i].lane === 0) { drawCube(cs[i]); if (cs[i].ok) on = true; }
      var tp = iso(9, BY - 1.6, 7.6), tx = tp[0], ty = tp[1];
      fx.strokeStyle = on ? "rgba(" + AM + ",1)" : "rgba(" + BO + ",0.3)"; fx.lineWidth = 1;
      fx.strokeRect(tx - 6, ty - 6, 12, 12);
      if (on) { fx.beginPath(); fx.moveTo(tx - 3, ty); fx.lineTo(tx - 1, ty + 3); fx.lineTo(tx + 4, ty - 3); fx.stroke(); }
      fx.fillStyle = on ? "rgba(" + AM + ",1)" : "rgba(" + BO + ",0.5)"; fx.font = "10px ui-monospace, Menlo, monospace";
      fx.fillText("APPROVED", tx + 10, ty + 4);
      fx.fillStyle = "rgba(" + BO + ",0.6)";
      fx.fillText("PLANT EAST / LINE 01", 16, 22);
      fx.fillText("ISO 30\u00b0", FW - 70, 22);
      fx.fillText("IN LINE " + FL.active + " \u00b7 SHIPPED " + FL.shipped, 16, FH - 16);
    };
    if (R) {
      /* static frame: one cube per station, one in transit, one on the return lane */
      var put = function (n, x, lane, k, st, wait, ok) { var c = FL.cubes[n]; c.on = true; c.x = x; c.lane = lane; c.k = k; c.st = st; c.wait = wait; c.ok = ok; };
      put(0, -12, 0, 0, 0, 0, 0); put(1, -9, 0, 0, 1, 0.3, 0); put(2, -3, 0, 1, 1, 0.5, 0);
      put(3, 3, 0, 2, 1, 0.6, 0); put(4, 9, 0, 3, 1, 0.5, 1); put(5, 0, 1, 2, 2, 0, 0); put(6, 13, 0, 4, 0, 0, 0);
      FL.active = 7;
      drawPlant(3);
    } else {
      for (var pre = 0; pre < 14 * 60; pre++) step(FL, 1 / 60);
      FL.shipped = 0;
      var last = 0;
      var loop = function (t) {
        if (!document.hidden) {
          var dt = last ? Math.min(0.05, (t - last) / 1000) : 0;
          ftime += dt; step(FL, dt); drawPlant(ftime);
        }
        last = document.hidden ? 0 : t;
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    }
  }

  /* drone */
  var btn = document.getElementById("drone");
  if (btn) {
    var ac = null, out = null;
    btn.addEventListener("click", function () {
      var on = btn.getAttribute("aria-pressed") !== "true";
      if (on && !ac) {
        var Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        ac = new Ctx();
        out = ac.createGain(); out.gain.value = 0;
        var lp = ac.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 420; lp.Q.value = 4;
        var o1 = ac.createOscillator(); o1.type = "sawtooth"; o1.frequency.value = 55;
        var o2 = ac.createOscillator(); o2.type = "triangle"; o2.frequency.value = 55.4; o2.detune.value = 7;
        var lfo = ac.createOscillator(); lfo.frequency.value = 0.07;
        var depth = ac.createGain(); depth.gain.value = 260;
        lfo.connect(depth); depth.connect(lp.frequency);
        o1.connect(lp); o2.connect(lp); lp.connect(out); out.connect(ac.destination);
        o1.start(); o2.start(); lfo.start();
      }
      if (!ac || !out) return;
      if (ac.state === "suspended") ac.resume();
      var now = ac.currentTime;
      out.gain.cancelScheduledValues(now);
      out.gain.setValueAtTime(out.gain.value, now);
      out.gain.linearRampToValueAtTime(on ? 0.04 : 0, now + 1.5);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
      btn.textContent = on ? "Drone: on" : "Drone: off";
    });
  }
})();
