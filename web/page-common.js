// Shared page chrome for the static routes + company/directory pages:
// theme toggle + copy-link. Externalized from three near-identical
// inline variants (company/directory/404 syncThemeBtn + copy-link, and
// the route pages' combined IIFE) so CSP script-src needs no
// 'unsafe-inline'. Behaviour preserved: aria-pressed always synced;
// aria-label set only when the button has no Light/Dark span labels
// (route variant); copy updates both button text and status line.
function syncThemeBtn() {
  const btn = document.getElementById("theme-toggle");
  const cur = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  const tc = document.getElementById("theme-color");
  if (tc) tc.setAttribute("content", cur === "dark" ? "#0a0a0c" : "#f7f7f5");
  if (btn) {
    btn.setAttribute("aria-pressed", String(cur === "dark"));
    if (!btn.querySelector(".tt-to-light")) btn.setAttribute("aria-label", cur === "dark" ? "Light mode" : "Dark mode");
  }
}
(function () {
  var btn = document.getElementById("theme-toggle");
  if (btn) btn.addEventListener("click", function () {
    var next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("ame_theme_v2", next); } catch (e) {}
    syncThemeBtn();
  });
  syncThemeBtn();
  var b = document.getElementById("copy-link-btn"), s = document.getElementById("copy-link-status");
  if (!b) return;
  b.addEventListener("click", function () {
    var url = location.href;
    function done(ok) {
      b.textContent = ok ? "Copied" : "Copy failed";
      if (s) s.textContent = ok ? "Link copied to clipboard." : "Copy failed \u2014 copy the address bar URL instead.";
      setTimeout(function () { b.textContent = "Copy link"; if (s) s.textContent = ""; }, 2500);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(function () { done(true); }, function () { done(false); });
    } else {
      try {
        var ta = document.createElement("textarea");
        ta.value = url; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select();
        var ok = document.execCommand("copy");
        document.body.removeChild(ta); done(ok);
      } catch (e) { done(false); }
    }
  });
})();

// UI/UX (Jan 1, 2027): with 14 labs, the current lab in the labs
// strip is often off-screen on a phone. Scroll the strip (never
// the page) so the current lab is visible on load, and mark the
// strip scrollable for assistive tech.
(function () {
  var strip = document.querySelector(".labs-switcher-links");
  var current = strip && strip.querySelector(".is-current");
  if (!strip || !current) return;
  strip.setAttribute("tabindex", "0");
  strip.setAttribute("aria-label", "Labs — scroll sideways for more");
  var target = current.offsetLeft - (strip.clientWidth - current.clientWidth) / 2;
  strip.scrollLeft = Math.max(0, target);
})();
