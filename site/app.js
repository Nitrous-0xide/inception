/* INCEPTION static site — progressive enhancement only.
   Everything on the page works with JavaScript disabled; this file adds
   (1) copy-to-clipboard buttons and (2) a simulation of the TUI's animated
   "working" border. No network requests, no analytics, no dependencies. */
(function () {
  "use strict";

  /* ------------------------------------------------------------------ *
   * 1. Copy buttons
   * ------------------------------------------------------------------ */

  function copyText(text) {
    // Modern path: async clipboard API (needs a secure context — file:// and
    // https:// both qualify in current browsers, but we fall back regardless).
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(
        function () { return true; },
        function () { return legacyCopy(text); }
      );
    }
    return Promise.resolve(legacyCopy(text));
  }

  function legacyCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    var ok = false;
    try {
      ta.select();
      ta.setSelectionRange(0, text.length);
      ok = document.execCommand("copy");
    } catch (e) {
      ok = false;
    }
    document.body.removeChild(ta);
    return ok;
  }

  function initCopyButtons() {
    var buttons = document.querySelectorAll("button.copy");
    Array.prototype.forEach.call(buttons, function (btn) {
      var box = btn.parentNode;
      var code = box ? box.querySelector("pre code") : null;
      var payload = btn.getAttribute("data-copy");
      if (!payload && code) payload = code.textContent;
      if (!payload) return;
      payload = payload.replace(/\s+$/, "");

      btn.hidden = false;
      btn.setAttribute("aria-label", "Copy command to clipboard");

      var label = btn.textContent;
      var timer = null;

      btn.addEventListener("click", function () {
        copyText(payload).then(function (ok) {
          btn.textContent = ok ? "Copied" : "Press Ctrl+C";
          btn.classList.toggle("ok", !!ok);
          btn.classList.toggle("bad", !ok);
          if (timer) clearTimeout(timer);
          timer = setTimeout(function () {
            btn.textContent = label;
            btn.classList.remove("ok", "bad");
            timer = null;
          }, ok ? 1600 : 2600);
        });
      });
    });
  }

  /* ------------------------------------------------------------------ *
   * 2. Border FX simulation
   *
   * Mirrors src/borderfx.ts: two squares walk the frame's rails clockwise,
   * each dragging a decaying trail (8 lit cells per square, head included,
   * advancing 2 cells per 100 ms tick) through a fixed blue ramp. Corners
   * and junctions are joints, not track, so they are never lit.
   * ------------------------------------------------------------------ */

  var FX_ADVANCE = 2;   /* cells per tick            (BORDER_FX_ADVANCE) */
  var FX_COUNT = 2;     /* squares travelling        (BORDER_FX_COUNT)   */
  var FX_TRAIL = 8;     /* lit cells per square, head included            */
  var FX_TICK_MS = 100; /* TUI tick                  (TICK_MS)            */

  var TOP = 56;   /* cells along the top rail    */
  var BOT = 56;   /* cells along the bottom rail */
  var SIDE = 14;  /* cells down each side rail   */

  function buildRail(el, count) {
    var frag = document.createDocumentFragment();
    var cells = [];
    for (var i = 0; i < count; i++) {
      var c = document.createElement("i");
      c.className = "fx-c";
      frag.appendChild(c);
      cells.push(c);
    }
    el.appendChild(frag);
    return cells;
  }

  function initBorderFx() {
    var host = document.getElementById("fx");
    if (!host) return;

    var core = host.querySelector(".fx-core");

    var topEl = document.createElement("div");
    topEl.className = "fx-rail fx-top";
    var botEl = document.createElement("div");
    botEl.className = "fx-rail fx-bot";
    var midEl = document.createElement("div");
    midEl.className = "fx-mid";
    var leftEl = document.createElement("div");
    leftEl.className = "fx-rail fx-left";
    var rightEl = document.createElement("div");
    rightEl.className = "fx-rail fx-right";

    /* DOM order == clockwise perimeter order:
       top (left->right), right (top->bottom), bottom (right->left),
       left (bottom->top). The CSS reverses the bottom and left rows so the
       first child in each rail sits where the walk enters it. */
    var cells = []
      .concat(buildRail(topEl, TOP))
      .concat(buildRail(rightEl, SIDE))
      .concat(buildRail(botEl, BOT))
      .concat(buildRail(leftEl, SIDE));

    /* The four corner cells are joints, not track: the squares walk through
       them (the index advances) but a corner glyph is never replaced, so the
       frame's silhouette stays intact. Exactly what borderfx.ts does with
       `╭ ╮ ╰ ╯`. */
    var joints = [0, TOP, TOP + SIDE, TOP + SIDE + BOT];
    for (var j = 0; j < joints.length; j++) {
      cells[joints[j]].className = "fx-c joint";
    }
    function isJoint(i) {
      return i === joints[0] || i === joints[1] ||
             i === joints[2] || i === joints[3];
    }

    midEl.appendChild(leftEl);
    if (core) midEl.appendChild(core);
    midEl.appendChild(rightEl);

    host.appendChild(topEl);
    host.appendChild(midEl);
    host.appendChild(botEl);

    var LEN = cells.length;
    var offset = Math.floor(LEN / FX_COUNT); /* half a perimeter apart */
    var lit = new Array(LEN);
    for (var k = 0; k < LEN; k++) lit[k] = -1;

    function mod(n, m) { return ((n % m) + m) % m; }

    /* One pure frame: the whole animation is a function of the tick alone. */
    function paint(tick) {
      for (var i = 0; i < LEN; i++) {
        if (lit[i] !== -1) {
          cells[i].className = "fx-c";
          lit[i] = -1;
        }
      }
      for (var s = 0; s < FX_COUNT; s++) {
        var head = mod(tick * FX_ADVANCE + s * offset, LEN);
        for (var d = 0; d < FX_TRAIL; d++) {
          var idx = mod(head - d, LEN);
          if (isJoint(idx)) continue; /* corners keep their own glyph */
          if (lit[idx] === -1 || d < lit[idx]) {
            lit[idx] = d;
            cells[idx].className = "fx-c l" + d;
          }
        }
      }
    }

    var reduce = window.matchMedia
      ? window.matchMedia("(prefers-reduced-motion: reduce)")
      : null;

    var tick = 0;
    var raf = 0;
    var last = 0;
    var running = false;

    function loop(now) {
      if (!running) return;
      if (now - last >= FX_TICK_MS) {
        tick += Math.floor((now - last) / FX_TICK_MS);
        last = now;
        paint(tick);
      }
      raf = window.requestAnimationFrame(loop);
    }

    function start() {
      if (running) return;
      if (reduce && reduce.matches) {
        paint(0); /* hold still, but still show the frame */
        return;
      }
      running = true;
      last = 0;
      raf = window.requestAnimationFrame(loop);
    }

    function stop() {
      running = false;
      if (raf) window.cancelAnimationFrame(raf);
      raf = 0;
    }

    /* Only animate while the panel is actually on screen. */
    if (window.IntersectionObserver) {
      var io = new IntersectionObserver(function (entries) {
        for (var i = 0; i < entries.length; i++) {
          if (entries[i].isIntersecting) start(); else stop();
        }
      }, { threshold: 0.05 });
      io.observe(host);
    } else {
      start();
    }

    if (reduce) {
      var onReduce = function () {
        if (reduce.matches) { stop(); paint(0); } else { start(); }
      };
      if (reduce.addEventListener) reduce.addEventListener("change", onReduce);
      else if (reduce.addListener) reduce.addListener(onReduce);
    }

    document.addEventListener("visibilitychange", function () {
      if (document.hidden) stop(); else start();
    });

    /* Paint immediately so the panel is never blank, even before the
       observer fires or if animation is unavailable. */
    paint(0);
  }

  /* ------------------------------------------------------------------ */

  function boot() {
    initCopyButtons();
    initBorderFx();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
