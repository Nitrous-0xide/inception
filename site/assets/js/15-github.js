/* ==========================================================================
   15-github.js — live GitHub data, silently degrading   (OWNER: TO)
   Feeds the two hooks already present in the markup:
     [data-gh-stars]   -> nav star count (hidden unless the count is > 0)
     [data-gh-release] -> release tag (markup already carries v0.1.18)
   Both fetches are optional. Any failure leaves the static fallback intact
   and never logs or throws.
   ========================================================================== */
(function () {
  "use strict";

  var REPO = "Nitrous-0xide/inception";
  var API = "https://api.github.com/repos/" + REPO;
  var CACHE_KEY = "inception-gh";
  var CACHE_TTL = 10 * 60 * 1000; /* 10 minutes */

  var starEls = document.querySelectorAll("[data-gh-stars]");
  var relEls = document.querySelectorAll("[data-gh-release]");
  if (!starEls.length && !relEls.length) return;

  function readCache() {
    try {
      var raw = sessionStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      var obj = JSON.parse(raw);
      if (!obj || typeof obj.t !== "number") return null;
      if (Date.now() - obj.t > CACHE_TTL) return null;
      return obj;
    } catch (e) {
      return null;
    }
  }

  function writeCache(data) {
    try {
      data.t = Date.now();
      sessionStorage.setItem(CACHE_KEY, JSON.stringify(data));
    } catch (e) {}
  }

  function paint(data) {
    if (!data) return;

    if (typeof data.stars === "number" && data.stars > 0) {
      for (var i = 0; i < starEls.length; i++) {
        starEls[i].textContent = data.stars.toLocaleString("en-US");
        starEls[i].hidden = false;
      }
    }

    if (data.tag) {
      for (var j = 0; j < relEls.length; j++) {
        if (relEls[j].textContent.trim() !== data.tag) relEls[j].textContent = data.tag;
      }
    }
  }

  function get(url) {
    return fetch(url, { headers: { Accept: "application/vnd.github+json" } }).then(function (r) {
      if (!r.ok) throw new Error("http " + r.status);
      return r.json();
    });
  }

  var cached = readCache();
  if (cached) {
    paint(cached);
    return;
  }

  /* one combined attempt; each part is allowed to fail on its own */
  Promise.all([
    get(API).then(
      function (d) {
        return { stars: typeof d.stargazers_count === "number" ? d.stargazers_count : undefined };
      },
      function () {
        return {};
      }
    ),
    get(API + "/releases/latest").then(
      function (d) {
        return { tag: typeof d.tag_name === "string" ? d.tag_name : undefined };
      },
      function () {
        return {};
      }
    ),
  ]).then(function (parts) {
    var data = {};
    for (var i = 0; i < parts.length; i++) {
      for (var k in parts[i]) {
        if (Object.prototype.hasOwnProperty.call(parts[i], k)) data[k] = parts[i][k];
      }
    }
    if (data.stars === undefined && data.tag === undefined) return;
    paint(data);
    writeCache(data);
  });
})();
