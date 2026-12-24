(() => {
  const root = document.getElementById("pi-demo");
  if (!root) return;

  // Fixed, bilingual sample data. No command, file or model API is called.
  const paths = {
    folder: "M4 4h5l2 3h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z",
    replay: "M3 4v6h6M3 10a9 9 0 1 1 2 8",
    bulb: "M9 18v-1c0-2-4-3-4-8a7 7 0 1 1 14 0c0 5-4 6-4 8v1ZM10 21h4",
    file: "M5 3h10l4 4v14H5ZM14 3v5h5M9 12h6M9 16h4",
    edit: "M19 14v6q0 1-1 1H4q-1 0-1-1V6q0-1 1-1h6M8 16l1-4 10-10 3 3-10 10Z",
    shell: "M2 4H22V20H2ZM6 9l3 3-3 3m7 0h5",
    down: "m6 9 6 6 6-6",
    tick: "m5 12 4 4 10-10",
    steer: "M9 5 3 11l6 6M4 11h10q7 0 7 8",
  };
  const icon = (key) => `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[key]}"/></svg>`;
  const text = (zh, en) => `<span data-en="${en}">${zh}</span>`;
  const step = (id, symbol, label, title, body, meta = "") => `
    <button type="button" class="pi-line" aria-expanded="false" aria-controls="pi-${id}">
      ${icon(symbol)}${label}<span class="pi-file">${title}</span>
      <span class="pi-extra">${meta}</span>${icon("down")}
    </button>
    <div id="pi-${id}" class="pi-detail" aria-hidden="true">
      <div class="pi-sheet">${body}</div>
    </div>`;

  root.innerHTML = `
    <div class="pi-head">
      ${icon("folder")}<strong>Inkpad</strong><i>/</i>${text("Pi 工作区", "Pi workspace")}
      <button type="button" class="pi-replay">${icon("replay")}${text("重播", "Replay")}</button>
    </div>
    <div class="pi-main">
      <div class="pi-question">${text("给 HTML 导出加快捷键，跑一下测试。", "Add a shortcut for HTML export and run the tests.")}</div>
      <div class="pi-author">
        <img src="assets/claude-color.svg" width="24" height="24" alt="">
        <strong>Sonnet 4.6</strong><span class="pi-status" aria-live="polite">
          <span class="pi-busy">${text("执行中", "Running")}</span>
          <span class="pi-finished">${icon("tick")}${text("已完成", "Done")}</span>
        </span>
      </div>
      <div class="pi-trace">
        ${step(
          "thinking",
          "bulb",
          text("思考过程", "Reasoning"),
          "",
          `<div class="pi-notes">
            ${text("先检查快捷键映射，确认保存和导出是否已经绑定，再复用编辑器现有的导出函数。", "I’ll check the shortcut map for existing bindings and reuse the editor’s export function.")}
            <span class="pi-bonus">${text("为 PDF 单独分配一个组合键，保留 HTML 的快捷键。", "Give PDF its own shortcut and keep the HTML binding.")}</span>
          </div>`,
        )}
        ${step(
          "reading",
          "file",
          text("读取文件", "Read file"),
          "src/shortcuts.ts",
          `<div class="pi-code">
             <div><b>8</b>export const shortcuts = {</div>
             <div><b>9</b>  "Mod-s": saveDocument,</div>
             <div><b>10</b>  "Mod-e": exportDraft,</div>
             <div><b>11</b>};</div>
           </div>`,
        )}
        ${step(
          "editing",
          "edit",
          text("编辑文件", "Edit file"),
          "src/shortcuts.ts",
          `<div class="pi-code">
             <div><b>8</b>  export const shortcuts = {</div>
             <div><b>9</b>    "Mod-s": saveDocument,</div>
             <div class="pi-minus"><b>10</b>−   "Mod-e": exportDraft,</div>
             <div class="pi-plus"><b>10</b>+   "Mod-Shift-e": () =&gt; exportAs("html"),</div>
             <div class="pi-plus pi-bonus"><b>11</b>+   "Mod-Shift-p": () =&gt; exportAs("pdf"),</div>
             <div><b><span class="pi-basic">11</span><span class="pi-bonus">12</span></b>  };</div>
           </div>`,
          `<span class="pi-green">+<span class="pi-basic">1</span><span class="pi-bonus">2</span></span><span class="pi-red">−1</span>`,
        )}
        ${step(
          "running",
          "shell",
          text("执行命令", "Run"),
          "npm test",
          `<div class="pi-output">
            <div>$ npm test</div>
            <div><span class="pi-green">✓</span> tests/export.test.ts (4)</div>
            <div><span class="pi-green">✓</span> tests/shortcuts.test.ts (<span class="pi-basic">3</span><span class="pi-bonus">4</span>)</div>
            <div class="pi-green"><span class="pi-basic">7</span><span class="pi-bonus">8</span> passed · 0 failed</div>
          </div>`,
        )}
      </div>
      <div class="pi-answer" aria-live="polite">
        <div class="pi-working">${text("Pi 正在处理项目文件…", "Pi is working on the project…")}</div>
        <div class="pi-complete">
          <span class="pi-basic">${text("Ctrl + Shift + E 导出 HTML，7 项测试通过。", "Ctrl + Shift + E exports HTML. All 7 tests passed.")}</span>
          <span class="pi-bonus">${text("已增加 Ctrl + Shift + P 导出 PDF，8 项测试通过。", "Ctrl + Shift + P now exports PDF. All 8 tests passed.")}</span>
        </div>
      </div>
      <button type="button" class="pi-insert">
        ${icon("steer")}
        <span class="pi-basic">
          <b class="pi-busy">${text("插话", "Add a request")}</b>
          <b class="pi-finished">${text("追问", "Follow up")}</b>
          ${text("也加上 PDF 导出快捷键", "Add a PDF shortcut too")}
        </span>
        <span class="pi-bonus">${text("已补充「也加上 PDF 导出快捷键」", "Added “Include a PDF shortcut too”")}</span>
      </button>
    </div>
    <div class="pi-caption">
      ${text("通过 SDK 接入 Pi，会话由 Rikkahub 保存。", "Pi connects via its SDK. Rikkahub stores the session.")}
      ${text("示例不读写文件或执行命令。", "Demo only. No file access or commands.")}
    </div>
  `;

  const rows = [...root.querySelectorAll(".pi-line")];
  const insert = root.querySelector(".pi-insert");
  const replay = root.querySelector(".pi-replay");
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let timer = null;
  let remaining = null,
    deadline = 0;
  let visible = !("IntersectionObserver" in window);
  let started = false;
  let current = 2;

  function display(index, playing) {
    current = index;
    root.classList.toggle("pi-playing", playing);
    rows.forEach((button, i) => {
      const open = index === i;
      button.classList.toggle("pi-pending", playing && i > index);
      button.setAttribute("aria-expanded", String(open));
      button.nextElementSibling.setAttribute("aria-hidden", String(!open));
    });
  }

  function stop() {
    clearTimeout(timer);
    timer = remaining = null;
  }

  function syncTimer() {
    if (!visible || document.hidden) {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
        remaining = Math.max(0, deadline - performance.now());
      }
    } else if (remaining !== null && timer === null) {
      deadline = performance.now() + remaining;
      timer = setTimeout(() => play(current + 1), remaining);
    }
  }

  function play(index) {
    stop();
    started = true;
    if (index >= rows.length) {
      display(2, false);
      return;
    }
    display(index, true);
    remaining = [2100, 1650, 2700, 1800][index];
    syncTimer();
  }

  function addPdf(active) {
    root.classList.toggle("pi-with-pdf", active);
    insert.disabled = active;
  }

  rows.forEach((row, i) =>
    row.addEventListener("click", () => {
      stop();
      started = true;
      display(current === i ? -1 : i, false);
    }),
  );
  replay.addEventListener("click", () => {
    addPdf(false);
    play(0);
  });
  insert.addEventListener("click", () => {
    addPdf(true);
    if (motion.matches) {
      stop();
      display(2, false);
    } else {
      play(2);
    }
  });
  motion.addEventListener("change", () => {
    if (motion.matches) {
      stop();
      display(2, false);
    }
  });
  display(2, false);
  document.addEventListener("visibilitychange", syncTimer);
  if ("IntersectionObserver" in window) {
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        visible = entry.isIntersecting;
        if (!started && !motion.matches && entry.intersectionRatio >= 0.36) play(0);
        else syncTimer();
      },
      { threshold: [0, 0.36] },
    );
    observer.observe(root);
  }
})();
