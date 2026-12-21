/* ==========================================================================
   71-install-tabs.js — OS tabs for the installation section   (OWNER: TO)
   Mirrors the hero's tab pattern: click, arrow keys, Home/End, and a
   sensible default. With JS off both panels are shown (see the CSS rule).
   ========================================================================== */
(function () {
  "use strict";

  var root = document.querySelector("[data-install-tabs]");
  if (!root) return;

  var tabs = Array.prototype.slice.call(root.querySelectorAll('[role="tab"]'));
  var panels = Array.prototype.slice.call(root.querySelectorAll('[role="tabpanel"]'));
  if (!tabs.length) return;

  function select(os, focus) {
    tabs.forEach(function (tab) {
      var on = tab.dataset.installOs === os;
      tab.setAttribute("aria-selected", on ? "true" : "false");
      tab.tabIndex = on ? 0 : -1;
      if (on && focus) tab.focus();
    });
    panels.forEach(function (panel) {
      panel.hidden = panel.dataset.installPanel !== os;
    });
  }

  tabs.forEach(function (tab, i) {
    tab.addEventListener("click", function () {
      select(tab.dataset.installOs);
    });
    tab.addEventListener("keydown", function (ev) {
      var next = null;
      if (ev.key === "ArrowRight" || ev.key === "ArrowDown") next = tabs[(i + 1) % tabs.length];
      if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") next = tabs[(i - 1 + tabs.length) % tabs.length];
      if (ev.key === "Home") next = tabs[0];
      if (ev.key === "End") next = tabs[tabs.length - 1];
      if (next) {
        ev.preventDefault();
        select(next.dataset.installOs, true);
      }
    });
  });

  var uaData = navigator.userAgentData;
  var platform = (uaData && uaData.platform) || navigator.platform || "";
  var ua = navigator.userAgent || "";
  var isWindows = /win/i.test(platform) || /Windows/i.test(ua);
  select(isWindows ? "windows" : "linux");
})();
