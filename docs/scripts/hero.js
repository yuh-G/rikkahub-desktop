(() => {
  const svg = document.querySelector(".ink-links");
  const keys = [...document.querySelectorAll("[data-provider]")];
  const panel = document.querySelector("#desk-live");
  const compact = matchMedia("(max-width:780px)");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  function draw() {
    const box = svg.getBoundingClientRect(),
      w = box.width,
      h = box.height;
    // Ignore the window's entrance transform while positioning the endpoints.
    const left = panel.parentElement.getBoundingClientRect().left - box.left;
    const screenWidth = w - 2 * left;
    let art = "";
    for (const [i, btn] of keys.entries()) {
      const size = btn.getBoundingClientRect();
      const x = size.x + size.width / 2 - box.left,
        y = size.y + size.height / 2 - box.top;
      const live = btn.getAttribute("aria-pressed") === "true";
      const c = btn.style.getPropertyValue("--c");
      const side = i < 3 ? 1 : -1;
      const edge = i < 3 ? left : w - left;
      const j = i % 3;
      const end = compact.matches ? x : edge + side * screenWidth * [0.208, 0.112, 0.041][j];
      const target = h - 5;
      let d;
      if (compact.matches) d = `M${x},${y}V${target}`;
      else {
        const cp = side * [0.076, 0.078, 0.032][j] * w;
        d = `M${x},${y} C${x + cp},${y} ${end},${y + (h - y) * 0.32} ${end},${target}`;
        const start = i < 3 ? -80 : w + 80;
        const v = i < 3 ? 1 : -1;
        for (let k = -9; k <= 9; k++) {
          const m = k / 9;
          const path = `M${start},${y + [0.27 * h, -0.19 * h, -0.07 * h][j] + m * h * 0.16} C${x - v * w * 0.08},${y - h * 0.23 + m * 20} ${x - v * 90},${y + 45 * m} ${x},${y}`;
          art += `<path d="${path}" stroke="${c}" stroke-opacity="${0.115 - 0.055 * Math.abs(m)}" stroke-width=".72"/>`;
        }
      }
      art += `<path d="${d}" stroke="#768478" stroke-width="1" stroke-opacity=".42" stroke-dasharray="2 5"/>`;
      if (live) {
        art += `<path class="wire-live" d="${d}" stroke="${c}" stroke-opacity=".72" pathLength="1" stroke-width="1.55"/>`;
        if (!reduced.matches) {
          art += `<circle r="4" fill="${c}" stroke="#fff" stroke-width="1.5"><animateMotion dur="${1.9 + i * 0.21}s" repeatCount="indefinite" path="${d}" /></circle>`;
        }
      }
      art += `<circle cx="${end}" cy="${target}" r="${live ? 4 : 2.2}" stroke="${live ? "#fff" : "#95a093"}" stroke-width="${live ? 1.7 : 1}" fill="${live ? c : "#fff"}"/>`;
    }
    svg.innerHTML = art;
    svg.setCurrentTime(0);
  }
  const io = new IntersectionObserver(([e]) => (e.isIntersecting ? svg.unpauseAnimations() : svg.pauseAnimations()));
  io.observe(svg);
  const resize = new ResizeObserver(draw);
  resize.observe(svg);
  document.addEventListener("modelselect", draw);
  document.fonts.ready.then(draw);
  // The entrance animation temporarily offsets the controls' measured bounds.
  keys[keys.length - 1].addEventListener("animationend", draw, { once: true });
  reduced.addEventListener("change", draw);
})();
(() => {
  const more = document.getElementById("more");
  const platforms = document.getElementById("platforms");
  const setMenu = (open) => {
    more.setAttribute("aria-expanded", String(open));
    platforms.hidden = !open;
  };
  more.addEventListener("click", () => setMenu(platforms.hidden));
  document.addEventListener("click", (e) => {
    if (!more.contains(e.target)) setMenu(false);
  });
  document.addEventListener("focusin", (e) => {
    if (!more.parentElement.contains(e.target)) setMenu(false);
  });
  more.parentElement.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !platforms.hidden) {
      setMenu(false);
      more.focus();
    }
    if (!["ArrowDown", "ArrowUp"].includes(e.key)) return;
    e.preventDefault();
    setMenu(true);
    const items = Array.from(platforms.querySelectorAll("a"));
    const index = items.indexOf(document.activeElement);
    const next = e.key === "ArrowDown" ? index + 1 : index < 0 ? -1 : index - 1;
    items[(next + items.length) % items.length].focus();
  });
})();
