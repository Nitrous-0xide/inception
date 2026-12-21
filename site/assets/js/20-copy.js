/* ==========================================================================
   20-copy.js — generic copy-to-clipboard for any [data-copy] button
   Works inside .cmd blocks and any other element that has a text source.
   Text source resolution, in order:
     1. the button's own data-copy-text
     2. the nearest [data-cmd] .cmd__text
     3. the element referenced by aria-controls / data-copy-target
   ========================================================================== */
(function () {
  "use strict";

  function sourceText(btn) {
    if (btn.dataset.copyText) return btn.dataset.copyText;
    var host = btn.closest("[data-cmd]");
    if (host) {
      var t = host.querySelector(".cmd__text");
      if (t) return t.textContent.trim();
    }
    var sel = btn.getAttribute("data-copy-target");
    if (sel) {
      var el = document.querySelector(sel);
      if (el) return el.textContent.trim();
    }
    return "";
  }

  function announce(btn, host, ok) {
    var status = host ? host.querySelector(".cmd__status") : null;
    if (!status) {
      status = btn.querySelector(".cmd__status");
    }
    if (!status) {
      status = document.createElement("span");
      status.className = "cmd__status sr-only";
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      btn.parentNode.appendChild(status);
    }
    status.textContent = ok ? "Copied to clipboard" : "Press Ctrl+C to copy";
  }

  function flash(btn, host) {
    var label = btn.querySelector(".cmd__label");
    var original = btn.dataset.origLabel || (label ? label.textContent : "");
    btn.dataset.origLabel = original;
    btn.dataset.copied = "true";
    if (label) label.textContent = "Copied";
    clearTimeout(btn._copyTimer);
    btn._copyTimer = setTimeout(function () {
      btn.dataset.copied = "false";
      if (label) label.textContent = original;
    }, 1800);
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      try {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        var ok = document.execCommand("copy");
        document.body.removeChild(ta);
        ok ? resolve() : reject(new Error("execCommand copy failed"));
      } catch (e) {
        reject(e);
      }
    });
  }

  document.addEventListener("click", function (ev) {
    var btn = ev.target.closest ? ev.target.closest("[data-copy]") : null;
    if (!btn) return;
    ev.preventDefault();
    var text = sourceText(btn);
    if (!text) return;
    var host = btn.closest("[data-cmd]");
    copyText(text).then(
      function () {
        flash(btn, host);
        announce(btn, host, true);
      },
      function () {
        announce(btn, host, false);
      }
    );
  });
})();
