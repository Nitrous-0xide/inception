/* ==========================================================================
   10-reveal.js — shared scroll-reveal for [data-reveal] elements  (OWNER: TO)
   One observer for the whole page. Adds .is-in once, unobserves, and does
   nothing when the user prefers reduced motion.
   ========================================================================== */
(function () {
  "use strict";

  var nodes = document.querySelectorAll("[data-reveal]");
  if (!nodes.length) return;

  var reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduce || !("IntersectionObserver" in window)) {
    for (var i = 0; i < nodes.length; i++) nodes[i].classList.add("is-in");
    return;
  }

  var io = new IntersectionObserver(
    function (entries) {
      for (var i = 0; i < entries.length; i++) {
        if (!entries[i].isIntersecting) continue;
        var el = entries[i].target;
        var delay = parseInt(el.getAttribute("data-reveal-delay") || "0", 10);
        if (delay) el.style.transitionDelay = delay + "ms";
        el.classList.add("is-in");
        io.unobserve(el);
      }
    },
    { rootMargin: "0px 0px -8% 0px", threshold: 0.08 }
  );

  for (var j = 0; j < nodes.length; j++) io.observe(nodes[j]);
})();
