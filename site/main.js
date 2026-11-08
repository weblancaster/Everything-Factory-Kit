(function () {
  document.documentElement.classList.add("js");
  var R = matchMedia("(prefers-reduced-motion: reduce)").matches;
  var qsa = function (sel, root) { return [].slice.call((root || document).querySelectorAll(sel)); };

  function onView(el, fn) {
    if (!el) return;
    var done = false;
    function c() {
      if (!done && el.getBoundingClientRect().top < innerHeight * 0.8) {
        done = true;
        fn(el);
        removeEventListener("scroll", c);
      }
    }
    addEventListener("scroll", c, { passive: true });
    c();
  }

  function wireCopyButtons(root) {
    qsa(".copy", root).forEach(function (btn) {
      btn.addEventListener("click", async function () {
        var text = btn.getAttribute("data-copy");
        if (!text) {
          var pre = btn.parentElement ? btn.parentElement.querySelector("pre") : null;
          text = pre ? pre.textContent || "" : "";
        }
        if (!text) return;
        if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
        btn.classList.add("done");
        var old = btn.textContent;
        btn.textContent = "Copied";
        setTimeout(function () {
          btn.classList.remove("done");
          btn.textContent = old;
        }, 900);
      });
    });
  }

  function wireTablists(root) {
    qsa('[role="tablist"]', root).forEach(function (list) {
      var tabs = qsa('[role="tab"]', list);
      if (!tabs.length) return;

      function activate(tab) {
        tabs.forEach(function (t) {
          var on = t === tab;
          t.setAttribute("aria-selected", on ? "true" : "false");
          t.tabIndex = on ? 0 : -1;
          var pid = t.getAttribute("aria-controls");
          if (!pid) return;
          var panel = document.getElementById(pid);
          if (panel) panel.hidden = !on;
        });
      }

      tabs.forEach(function (tab) {
        tab.addEventListener("click", function () { activate(tab); });
      });

      list.addEventListener("keydown", function (ev) {
        if (ev.key !== "ArrowRight" && ev.key !== "ArrowLeft" && ev.key !== "Home" && ev.key !== "End") return;
        ev.preventDefault();
        var i = tabs.indexOf(document.activeElement);
        if (i < 0) i = tabs.findIndex(function (t) { return t.getAttribute("aria-selected") === "true"; });
        if (ev.key === "ArrowRight") i = (i + 1) % tabs.length;
        if (ev.key === "ArrowLeft") i = (i - 1 + tabs.length) % tabs.length;
        if (ev.key === "Home") i = 0;
        if (ev.key === "End") i = tabs.length - 1;
        tabs[i].focus();
        activate(tabs[i]);
      });

      var selected = tabs.find(function (t) { return t.getAttribute("aria-selected") === "true"; }) || tabs[0];
      activate(selected);
    });
  }

  wireCopyButtons(document);
  wireTablists(document);

  var rvs = qsa(".rv");
  function sweep() {
    var h = innerHeight * 0.92;
    rvs = rvs.filter(function (el) {
      if (el.getBoundingClientRect().top < h) {
        el.classList.add("in");
        return false;
      }
      return true;
    });
  }
  addEventListener("scroll", sweep, { passive: true });
  addEventListener("resize", sweep);
  sweep();

  var EX = {
    launch: { ask: "Launch the new product", make: "Page, emails, ads, help answers", check: "Price mismatch caught", yes: "Price approved", done: "Everything goes live together", s: ["You ask your AI to launch the new product.", "It makes the page, the emails, the ads and the help answers.", "Caught: the ads say $49, the page says $59.", "Fixed in every piece and passed.", "The price needs your yes.", "Done. Everything goes live together."] },
    onboard: { ask: "Get Maya ready for Monday", make: "Accounts, first-week plan, welcome pack", check: "Missing access caught", yes: "Access approved", done: "Ready for day one", s: ["You ask your AI to get your new hire ready for Monday.", "It sets up accounts, plans her first week and writes the welcome pack.", "Caught: the plan books a training she has no access to.", "Access added and passed.", "New access needs your yes.", "Done. Maya is ready for day one."] },
    trip: { ask: "Plan our family trip to Lisbon", make: "Flights, hotel, day-by-day plan, packing list", check: "Date clash caught", yes: "Bookings approved", done: "Trip ready to book", s: ["You ask your AI to plan your family trip to Lisbon.", "It finds flights and a hotel, plans each day and writes the packing list.", "Caught: the hotel starts a day after you land.", "Dates fixed and passed.", "Anything you pay for needs your yes.", "Done. Your trip is ready to book."] },
  };
  var ORDER = ["launch", "onboard", "trip"], SEQ = [[0, "on", 0], [1, "on", 1], [2, "bad", 2], [1, "on", null], [2, "fin", 3], [3, "on", 4], [4, "fin", 5]];
  var demo = document.getElementById("demo");
  if (demo) {
    var cap = document.getElementById("cap"), pause = document.getElementById("pause");
    var st = qsa(".st", demo), picks = qsa(".pick", demo);
    var cur = 0, step = 0, timer = null, paused = false;
    function fill() {
      var e = EX[ORDER[cur]];
      st.forEach(function (s) { var p = s.querySelector("p"); if (p) p.textContent = e[p.dataset.t]; });
      picks.forEach(function (b) { b.setAttribute("aria-pressed", b.dataset.ex === ORDER[cur] ? "true" : "false"); });
    }
    function show(k) {
      var x = SEQ[k];
      st.forEach(function (s) { s.classList.remove("on", "bad", "fin"); });
      st[x[0]].classList.add(x[1]);
      if (x[2] !== null && cap) cap.textContent = EX[ORDER[cur]].s[x[2]];
    }
    function tick() {
      if (paused) return;
      show(step);
      var last = step === SEQ.length - 1;
      timer = setTimeout(function () {
        if (last) { step = 0; cur = (cur + 1) % 3; fill(); }
        else step++;
        tick();
      }, last ? 2600 : 1500);
    }
    function restart() { clearTimeout(timer); step = 0; fill(); tick(); }
    picks.forEach(function (b) { b.addEventListener("click", function () { cur = ORDER.indexOf(b.dataset.ex); restart(); }); });
    if (pause) pause.addEventListener("click", function () {
      paused = !paused;
      pause.setAttribute("aria-pressed", paused ? "true" : "false");
      pause.setAttribute("aria-label", paused ? "Play the example" : "Pause the example");
      demo.classList.toggle("paused", paused);
      clearTimeout(timer);
      if (!paused) tick();
    });
    document.addEventListener("visibilitychange", function () { clearTimeout(timer); if (!document.hidden && !paused) tick(); });
    restart();
  }

  var uses = document.getElementById("uses");
  if (uses) {
    var rows = qsa("li", uses);
    onView(uses, function () {
      if (R) { rows.forEach(function (r) { r.classList.add("lit"); }); return; }
      var u = 0;
      setInterval(function () {
        rows.forEach(function (r) { r.classList.remove("lit"); });
        rows[u % rows.length].classList.add("lit");
        u++;
      }, 1300);
    });
  }

  var chat = document.getElementById("chat");
  if (chat) {
    var parts = qsa(":scope > *", chat);
    function runChat() {
      if (R) { parts.forEach(function (p) { if (!p.classList.contains("typing")) p.classList.add("show"); }); return; }
      var t = 0;
      parts.forEach(function (p) { p.classList.remove("show"); });
      parts.forEach(function (p) {
        var ty = p.classList.contains("typing");
        setTimeout(function () {
          p.classList.add("show");
          if (ty) setTimeout(function () { p.classList.remove("show"); }, 850);
        }, t);
        t += ty ? 900 : (p.classList.contains("phase") ? 500 : 1500);
      });
      setTimeout(runChat, t + 5000);
    }
    onView(chat, runChat);
  }

  onView(document.getElementById("finale"), function (el) { el.classList.add("in"); });
  globalThis.__efSite = { wireCopyButtons: wireCopyButtons, wireTablists: wireTablists };
})();
