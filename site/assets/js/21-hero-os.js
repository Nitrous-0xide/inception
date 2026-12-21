/* ==========================================================================
   21-hero-os.js — OS detection + tab behaviour for the hero install command
   OWNER: TO
   - detects Windows vs Linux from the UA and selects that tab
   - with no JS the CSS shows both panels (see the noscript fallback below)
   - arrow keys move between tabs (proper tablist semantics)
   ========================================================================== */
(function () {
  "use strict";

  var root = document.querySelector(".hero__install");
  if (!root) return;

  var tabs = Array.prototype.slice.call(root.querySelectorAll('[role="tab"]'));
  var panels = Array.prototype.slice.call(root.querySelectorAll('[role="tabpanel"]'));
  if (!tabs.length) return;

  function select(os, focus) {
    tabs.forEach(function (tab) {
      var on = tab.dataset.os === os;
      tab.setAttribute("aria-selected", on ? "true" : "false");
      tab.tabIndex = on ? 0 : -1;
      if (on && focus) tab.focus();
    });
    panels.forEach(function (panel) {
      panel.hidden = panel.dataset.osPanel !== os;
    });
  }

  tabs.forEach(function (tab, i) {
    tab.addEventListener("click", function () {
      select(tab.dataset.os);
    });
    tab.addEventListener("keydown", function (ev) {
      var next = null;
      if (ev.key === "ArrowRight" || ev.key === "ArrowDown") next = tabs[(i + 1) % tabs.length];
      if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") next = tabs[(i - 1 + tabs.length) % tabs.length];
      if (ev.key === "Home") next = tabs[0];
      if (ev.key === "End") next = tabs[tabs.length - 1];
      if (next) {
        ev.preventDefault();
        select(next.dataset.os, true);
      }
    });
  });

  /* choose the OS the visitor is most likely on */
  var uaData = navigator.userAgentData;
  var platform = (uaData && uaData.platform) || navigator.platform || "";
  var ua = navigator.userAgent || "";
  var isWindows = /win/i.test(platform) || /Windows/i.test(ua);
  select(isWindows ? "windows" : "linux");
})();
