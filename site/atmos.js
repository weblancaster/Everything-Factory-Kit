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
    var draw = function () {
      sx.setTransform(DPR, 0, 0, DPR, 0, 0);
      sx.clearRect(0, 0, S, S);
      sx.lineWidth = 0.8;
      var P = rings.map(function (r) { return r.map(proj); });
      for (var i = 0; i < P.length; i++) {
        for (var j = 0; j < sides; j++) {
          var a = P[i][j], b = P[i][(j + 1) % sides];
          var al = 0.25 + 0.6 * (1 - (a[2] + 0.6) / 1.2);
          sx.strokeStyle = i % 2 ? "rgba(228,223,211," + (al * 0.5).toFixed(2) + ")" : "rgba(217,144,54," + al.toFixed(2) + ")";
          sx.beginPath(); sx.moveTo(a[0], a[1]); sx.lineTo(b[0], b[1]);
          if (i + 1 < P.length) { var c = P[i + 1][j]; sx.moveTo(a[0], a[1]); sx.lineTo(c[0], c[1]); }
          sx.stroke();
        }
      }
      var top = proj([0, -1.7, 0]), bot = proj([0, 1.7, 0]);
      sx.strokeStyle = "rgba(217,144,54,0.5)";
      sx.beginPath(); sx.moveTo(top[0], top[1]); sx.lineTo(bot[0], bot[1]); sx.stroke();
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
      var spin = function () { if (!document.hidden && !drag) { ry += 0.004; draw(); } requestAnimationFrame(spin); };
      requestAnimationFrame(spin);
    }
  }

  /* telemetry */
  var tel = [].slice.call(document.querySelectorAll("[data-t]"));
  if (tel.length && !R) {
    setInterval(function () {
      if (document.hidden) return;
      tel.forEach(function (el) {
        var b = parseFloat(el.getAttribute("data-base")), a = parseFloat(el.getAttribute("data-amp"));
        el.textContent = (b + (Math.random() * 2 - 1) * a).toFixed(parseInt(el.getAttribute("data-fix"), 10));
      });
    }, 1400);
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
