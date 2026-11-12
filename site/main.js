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

  var rvs = qsa(".rv").concat(qsa("section"));
  function sweep() {
    var h = innerHeight * 0.92;
    rvs = rvs.filter(function (el) {
      if (el.getBoundingClientRect().top < h) {
        el.classList.add(el.tagName === "SECTION" ? "drawn" : "in");
        return false;
      }
      return true;
    });
  }
  addEventListener("scroll", sweep, { passive: true });
  addEventListener("resize", sweep);
  sweep();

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

  /* count-up: always lands on the exact data-value */
  var nums = qsa("[data-value]");
  if (nums.length && !R && typeof requestAnimationFrame === "function") {
    onView(document.getElementById("diag"), function () {
      var t0 = 0;
      function step(t) {
        if (!t0) t0 = t;
        var k = Math.min(1, (t - t0) / 1600), e = 1 - Math.pow(1 - k, 3);
        nums.forEach(function (el) {
          var v = parseInt(el.getAttribute("data-value"), 10);
          el.textContent = k >= 1 ? String(v) : String(Math.round(v * e));
        });
        if (k < 1) requestAnimationFrame(step);
      }
      requestAnimationFrame(step);
    });
  }

  onView(document.getElementById("finale"), function (el) { el.classList.add("in"); });
  globalThis.__efSite = { wireCopyButtons: wireCopyButtons, wireTablists: wireTablists };
})();
