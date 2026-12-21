/* ==========================================================================
   11-nav.js — sticky nav state + theme toggle   (OWNER: TO)
   ========================================================================== */
(function () {
  "use strict";

  /* ------------------------------- theme -------------------------------- */
  var root = document.documentElement;
  var KEY = "inception-theme";

  function stored() {
    try {
      return localStorage.getItem(KEY);
    } catch (e) {
      return null;
    }
  }

  function apply(theme) {
    root.setAttribute("data-theme", theme);
    var meta = document.querySelector('meta[name="theme-color"]:not([media])');
    if (meta) meta.setAttribute("content", theme === "light" ? "#F8F9FC" : "#090A0C");
    var btns = document.querySelectorAll("[data-theme-toggle]");
    for (var i = 0; i < btns.length; i++) {
      btns[i].setAttribute(
        "aria-label",
        theme === "light" ? "Switch to dark theme" : "Switch to light theme"
      );
      btns[i].setAttribute("aria-pressed", theme === "light" ? "true" : "false");
    }
  }

  apply(root.getAttribute("data-theme") === "light" ? "light" : "dark");

  document.addEventListener("click", function (ev) {
    var btn = ev.target.closest ? ev.target.closest("[data-theme-toggle]") : null;
    if (!btn) return;
    var next = root.getAttribute("data-theme") === "light" ? "dark" : "light";
    apply(next);
    try {
      localStorage.setItem(KEY, next);
    } catch (e) {}
  });

  /* a manual choice wins; until then follow the OS if it changes live */
  try {
    var mq = window.matchMedia("(prefers-color-scheme: light)");
    var onChange = function (e) {
      if (stored() === "light" || stored() === "dark") return;
      apply(e.matches ? "light" : "dark");
    };
    mq.addEventListener ? mq.addEventListener("change", onChange) : mq.addListener(onChange);
  } catch (e) {}

  /* ------------------------------- nav ---------------------------------- */
  var nav = document.querySelector("[data-nav]");
  if (!nav) return;

  var ticking = false;
  function update() {
    ticking = false;
    nav.classList.toggle("is-stuck", window.scrollY > 8);
  }

  window.addEventListener(
    "scroll",
    function () {
      if (ticking) return;
      ticking = true;
      window.requestAnimationFrame(update);
    },
    { passive: true }
  );

  update();
})();
