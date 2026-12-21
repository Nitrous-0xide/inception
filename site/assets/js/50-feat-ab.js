/* ==========================================================================
   50-feat-ab.js — reveal for Feature A (genealogy) + Feature B (timeline)
   Owner: Features A-B.
   Everything is visible with JS off; this only adds a staggered entrance.
   One observer per diagram, it unobserves after firing, it never runs when
   the user prefers reduced motion, and it does nothing off-screen.
   ========================================================================== */
(function () {
  "use strict";

  var reduce =
    window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var hasIO = "IntersectionObserver" in window;

  /* ---- one-shot reveal ------------------------------------------------- */
  function revealOn(node, cls, io) {
    if (!node) return;
    if (reduce || !hasIO) {
      node.classList.add(cls);
      return;
    }
    io.observe(node);
  }

  var targets = [];

  var io = hasIO
    ? new IntersectionObserver(
        function (entries) {
          for (var i = 0; i < entries.length; i++) {
            if (!entries[i].isIntersecting) continue;
            var el = entries[i].target;
            el.classList.add(el.getAttribute("data-feat-reveal-class") || "is-in");
            io.unobserve(el);
          }
        },
        { rootMargin: "0px 0px -6% 0px", threshold: 0.06 }
      )
    : null;

  function watch(node, cls) {
    if (!node) return;
    node.setAttribute("data-feat-reveal-class", cls);
    targets.push(node);
    if (reduce || !hasIO) node.classList.add(cls);
    else io.observe(node);
  }

  /* ---- Feature A: number the generations --------------------------------- */
  var tree = document.querySelector("[data-feat-a-tree]");
  if (tree) {
    var nodes = tree.querySelectorAll("[data-feat-a-node]");
    for (var n = 0; n < nodes.length; n++) {
      /* the generation index is the li's depth in the nested list */
      var depth = 0;
      var p = nodes[n].parentNode;
      while (p && p !== tree) {
        if (p.tagName === "UL") depth++;
        p = p.parentNode;
      }
      nodes[n].style.setProperty("--gen", String(depth));
    }
    watch(tree, "is-in");
  }

  /* ---- Feature B: number the rows --------------------------------------- */
  var rows = document.querySelector("[data-feat-b-rows]");
  if (rows) {
    var items = rows.children;
    for (var r = 0; r < items.length; r++) items[r].style.setProperty("--row", String(r));
    watch(rows, "is-in");
  }

  /* ---- section-level copy reveals --------------------------------------- */
  var reveals = document.querySelectorAll("[data-feat-reveal]");
  for (var k = 0; k < reveals.length; k++) {
    if (reduce || !hasIO) {
      reveals[k].classList.add("is-in");
      targets.push(reveals[k]);
    } else {
      watch(reveals[k], "is-in");
    }
  }

  /* ---- safety net: if the page was loaded mid-scroll or the observer fails,
     make sure nothing is left invisible ---------------------------------- */
  window.addEventListener("load", function () {
    setTimeout(function () {
      for (var i = 0; i < targets.length; i++) {
        var el = targets[i];
        var r = el.getBoundingClientRect();
        if (r.top < window.innerHeight && r.bottom > 0) {
          el.classList.add(el.getAttribute("data-feat-reveal-class") || "is-in");
        }
      }
    }, 60);
  });
})();
