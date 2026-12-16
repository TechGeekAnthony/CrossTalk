// The window's look (theme, text size, sidebar), kept on this PC and put on the page before it draws, so it never
// flashes the wrong theme. Changed in Settings → Appearance (app.js).
(function () {
  const get = (k, d) => localStorage.getItem(`crosstalk-${k}`) ?? d;
  const root = document.documentElement;
  const dark = matchMedia("(prefers-color-scheme: dark)");
  function apply() {
    const theme = get("theme", "dark");
    root.dataset.theme = theme === "system" ? (dark.matches ? "dark" : "light") : theme;
    root.style.setProperty("--chat-size", `${Number(get("text-size", "15")) || 15}px`);
    const w = Number(get("side-width", "260"));
    root.style.setProperty("--side-w", `${Math.min(480, Math.max(200, w || 260))}px`);
    root.dataset.side = get("side-place", "left");
    root.dataset.tight = get("side-tight", "") ? "on" : "";
  }
  apply();
  dark.addEventListener?.("change", apply);
  window.crosstalkLook = apply;
})();
