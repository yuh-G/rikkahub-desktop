(() => {
  const root = document.getElementById("flow-art");
  if (!root) return;

  // Local brand studies. The preview changes the viewport, never the SVG files.
  const works = [
    ["assets/brand.svg", "墨黑", "Ink"],
    ["assets/porcelain.svg", "暖白", "Porcelain"],
    ["assets/emerald.svg", "冷杉绿", "Fir green"],
  ];
  const paths = {
    board: "M6 3h12q3 0 3 3v12q0 3-3 3H6q-3 0-3-3V6q0-3 3-3Zm-3 14 5-5 5 5m-2-2 5-6 5 6M8 8h.1",
    gallery: "M3 3h7v7H3ZM14 3h7v7h-7ZM3 14h7v7H3ZM14 14h7v7h-7Z",
    zoomOut: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5M7.5 10.5h6",
    zoomIn: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5M7.5 10.5h6m-3-3v6",
    reset: "M3 4v6h6M3 10a9 9 0 1 1 2.4 8.1",
    compare: "M12 2v20M9 5H4q-2 0-2 2v10q0 2 2 2h5m6-14h5q2 0 2 2v10q0 2-2 2h-5",
    arrows: "m8 8-4 4 4 4m8-8 4 4-4 4",
    tick: "m5 12 4 4 10-10",
    next: "M4 12h16m-6-6 6 6-6 6",
  };
  const svg = (key) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[key]}"/></svg>`;
  const label = (zh, en) => `<span data-en="${en}">${zh}</span>`;
  const name = (i) => label(works[i][1], works[i][2]);
  const a11y = (zh, en) => `aria-label="${zh}" data-label-en="${en}"`;
  const thumbnail = (i) => `<img src="${works[i][0]}" alt="" draggable="false">`;
  const choices = (type, title, english) =>
    works
      .map(
        ([, zh, en], i) =>
          `<button type="button" data-${type}="${i}" ${a11y(title + zh, english + en)}>${thumbnail(i)}</button>`,
      )
      .join("");
  const formats = [
    [1, 1],
    [4, 3],
    [3, 4],
    [16, 9],
  ];
  const backgrounds = [
    ["grid", "透明", "Transparent"],
    ["light", "白色", "White"],
    ["dark", "深色", "Dark"],
  ];

  root.innerHTML = `
    <div class="art-shell">
      <div class="art-tabs" role="group" ${a11y("画板与作品库", "Studio and gallery")}>
        <button type="button" aria-pressed="true" aria-controls="art-board">${svg("board")}${label("画板工作台", "Studio")}</button>
        <button type="button" aria-pressed="false" aria-controls="art-gallery">${svg("gallery")}${label("作品库", "Gallery")}<span>3</span></button>
      </div>
      <div id="art-board">
        <div class="art-settings">
          <div class="art-selected">
            <strong>${label("当前作品", "Artwork")}</strong>
            <div class="art-title" aria-live="polite">${works.map((_, i) => `<div data-title="${i}">${thumbnail(i)}${name(i)}</div>`).join("")}</div>
          </div>
          <div class="art-refs">
            <strong>${label("参考图", "References")}</strong>
            <div class="art-strip">${choices("ref", "对比", "Compare with ")}</div>
          </div>
          <div class="art-aspect">
            <strong>${label("画幅比例", "Aspect ratio")}</strong>
            <div class="art-ratios">${formats.map(([x, y], i) => `<button type="button" data-size="${i}"><i style="aspect-ratio:${x}/${y}"></i>${x}:${y}</button>`).join("")}</div>
          </div>
          <div class="art-bg">
            <strong>${label("画布背景", "Background")}</strong>
            <div class="art-swatches">${backgrounds.map(([value, zh, en]) => `<button type="button" data-bg="${value}" ${a11y(zh, en)}><i></i></button>`).join("")}</div>
          </div>
        </div>
        <div class="art-work">
          <div class="art-tools">
            <button type="button" data-scale="-1" ${a11y("缩小", "Zoom out")}>${svg("zoomOut")}</button>
            <output aria-live="polite">100%</output>
            <button type="button" data-scale="1" ${a11y("放大", "Zoom in")}>${svg("zoomIn")}</button>
            <button type="button" data-reset-view ${a11y("重置画布", "Reset canvas")}>${svg("reset")}</button>
            <button type="button" data-compare aria-pressed="false">${svg("compare")}${label("对比", "Compare")}</button>
          </div>
          <div class="art-workspace">
            <div class="art-canvas">
              <img class="art-current" alt="" draggable="false">
              <div class="art-compare" hidden>
                <div class="art-before"><img alt="" draggable="false"></div>
                <i>${svg("arrows")}</i>
                <input type="range" min="0" max="100" value="50" ${a11y("拖动分隔线对比作品", "Drag to compare artwork")}>
              </div>
            </div>
          </div>
          <div class="art-meta" aria-live="polite">
            <span class="art-ref-name" hidden>${works.map((_, i) => `<span data-ref-title="${i}">${name(i)}</span>`).join("")} / </span>
            ${works.map((_, i) => `<span data-title="${i}">${name(i)}</span>`).join("")}
            <span class="art-dimensions"></span>
          </div>
        </div>
        <div class="art-strip art-rail" role="group" ${a11y("切换作品", "Select artwork")}>${choices("work", "预览", "Preview ")}</div>
      </div>
      <div id="art-gallery" hidden>
        <strong>${label("品牌图标设计稿", "Brand icon studies")}</strong>
        <div class="art-cards">${works
          .map(
            ([, zh, en], i) => `
          <button type="button" data-open="${i}" ${a11y("在画板中打开" + zh, "Open " + en + " in the studio")}>
            <span class="art-thumb">${thumbnail(i)}<i>${svg("tick")}</i></span>
            <span class="art-open">${name(i)}${svg("next")}</span>
          </button>`,
          )
          .join("")}</div>
      </div>
      <div class="art-caption">${label("本地预览 · 使用现有设计稿，不调用绘图服务", "Local preview of existing designs. No image service is used.")}</div>
    </div>`;

  const get = (selector) => root.querySelector(selector);
  const all = (selector) => [...root.querySelectorAll(selector)];
  const frame = get(".art-canvas");
  const divider = get(".art-compare input");
  const scales = [50, 75, 100, 125, 150, 175, 200];
  let selected = 0;
  let reference = 2;
  let ratio = 0;
  let background = "grid";
  let zoom = 2;
  let comparing = false;

  function refresh() {
    const [x, y] = formats[ratio];
    get(".art-current").src = works[selected][0];
    get(".art-compare img").src = works[reference][0];
    frame.style.setProperty("--ratio", x / y);
    frame.style.setProperty("--scale", scales[zoom] / 100);
    frame.dataset.paper = background;
    get(".art-compare").hidden = get(".art-ref-name").hidden = !comparing;
    get("[data-compare]").setAttribute("aria-pressed", comparing);
    get(".art-dimensions").textContent = " · " + x + ":" + y;
    get("output").textContent = scales[zoom] + "%";
    get('[data-scale="-1"]').disabled = zoom === 0;
    get('[data-scale="1"]').disabled = zoom === scales.length - 1;
    for (const element of all("[data-title]")) element.hidden = +element.dataset.title !== selected;
    for (const element of all("[data-ref-title]")) element.hidden = +element.dataset.refTitle !== reference;
    for (const [key, current] of Object.entries({
      work: selected,
      open: selected,
      ref: reference,
      size: ratio,
      bg: background,
    })) {
      for (const item of all("[data-" + key + "]")) {
        if (key === "ref") item.hidden = +item.dataset.ref === selected;
        item.setAttribute("aria-pressed", item.dataset[key] === String(current) && (key !== "ref" || comparing));
      }
    }
  }
  function setPage(panel) {
    for (const tab of all(".art-tabs button")) {
      const id = tab.getAttribute("aria-controls");
      tab.setAttribute("aria-pressed", id === panel);
      get("#" + id).hidden = panel !== id;
    }
  }
  function moveDivider() {
    frame.style.setProperty("--cut", divider.value + "%");
  }
  function resetCompare() {
    divider.value = "50";
    moveDivider();
  }
  divider.addEventListener("input", moveDivider);
  root.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button || !root.contains(button)) return;
    const data = button.dataset;
    if (button.hasAttribute("aria-controls")) return setPage(button.getAttribute("aria-controls"));
    if ("open" in data || "work" in data) {
      const next = Number(data.open ?? data.work);
      if (selected !== next) reference = selected;
      selected = next;
      comparing = false;
      if ("open" in data) {
        setPage("art-board");
        get('[data-work="' + selected + '"]').focus({ preventScroll: true });
      }
    } else if ("ref" in data) {
      reference = +data.ref;
      comparing = true;
      resetCompare();
    } else if ("compare" in data) {
      comparing = !comparing;
      if (comparing) resetCompare();
    } else if ("size" in data) ratio = +data.size;
    else if ("bg" in data) background = data.bg;
    else if ("scale" in data) zoom = Math.min(scales.length - 1, Math.max(0, zoom + Number(data.scale)));
    else if ("resetView" in data) {
      zoom = 2;
      ratio = 0;
      background = "grid";
      comparing = false;
      resetCompare();
    }
    refresh();
  });
  resetCompare();
  refresh();
})();
