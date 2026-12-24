(() => {
  const root = document.getElementById("overview");
  const workspace = document.getElementById("flow-pi");
  const transfer = document.getElementById("transfer");
  const t = (zh, en) => `<span data-en="${en}">${zh}</span>`;

  const reset =
    '<svg aria-hidden="true" class="s-icon" viewBox="0 0 24 24"><path d="M3 11a9 9 0 1 1 2 7M3 5v6h6"/></svg>';
  // Keep each view mounted so edits, selections and the artboard survive tab changes.
  function switchGroup(container, update) {
    const buttons = [...container.querySelectorAll("button")];
    function select(index) {
      buttons.forEach((button, i) => {
        button.setAttribute("aria-pressed", String(i === index));
        const id = button.getAttribute("aria-controls");
        if (id) document.getElementById(id).hidden = i !== index;
      });
      update(index);
    }
    buttons.forEach((button, i) => {
      button.addEventListener("click", () => select(i));
      button.addEventListener("keydown", (event) => {
        const direction = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
        if (!direction) return;
        event.preventDefault();
        const next = (i + direction + buttons.length) % buttons.length;
        buttons[next].focus();
        select(next);
      });
    });
  }
  const descriptions = root.querySelectorAll(".flow-mobile-description p");
  switchGroup(root.querySelector(".flow-tabs"), (index) => {
    descriptions.forEach((p, i) => (p.hidden = i !== index));
  });

  const files = workspace.querySelector("#fw-files");
  workspace.querySelector("#fw-toggle").onclick = (event) => {
    files.hidden = !files.hidden;
    event.currentTarget.setAttribute("aria-pressed", String(!files.hidden));
  };

  const custom = document.getElementById("flow-custom");
  const settings = [
    [
      "系统提示词",
      "System prompt",
      "system",
      "你是我的研究助手。回答时列出证据和出处，把原文结论与推测分开。遇到相互矛盾的来源时，说明分歧在哪里。",
      "You are my research assistant. Cite your sources and separate findings from speculation. Flag conflicts between sources.",
      "按助手设置，和独立的模型、记忆及工具一起生效。",
      "Each assistant has its own model, memory, instructions and tools.",
    ],
    [
      "工作区指令",
      "Workspace",
      "AGENTS.md",
      "先阅读 README.md 和现有测试。\n\n使用 TypeScript，沿用项目的格式。\n修改后运行 bun test，报告失败原因。",
      "Read README.md and existing tests first.\n\nUse TypeScript and follow project conventions.\nRun bun test and explain any failures.",
      "可编辑全局和项目级 AGENTS.md，为 Pi 指定工作习惯。",
      "Guide Pi with global and project-level AGENTS.md files.",
    ],
    [
      "搜索引擎",
      "Search engine",
      "Custom JS",
      "async function search(query, resultSize) {\n  const url = 'https://search.example/api';\n  const res = await fetch(url + '?q=' + encodeURIComponent(query));\n  const data = await res.json();\n  return { items: data.items.slice(0, resultSize) };\n}",
      null,
      "修改搜索地址和服务参数，或用 JavaScript 自定义搜索与网页抓取。",
      "Configure endpoints and service options, or write your own search and scrape scripts.",
    ],
    [
      "工具说明",
      "Tools",
      "generate_image",
      "制作海报和产品效果图时调用图像工具。架构图优先用 Mermaid，简单图标优先用 SVG。",
      "Call the image tool for posters and product renders. Prefer Mermaid for diagrams and SVG for simple icons.",
      "这段说明帮助主模型判断何时调用生图工具，对话和 Pi 共用。",
      "This guides when the main model calls the image tool, in both chat and Pi.",
    ],
  ];
  const locale = () => (document.documentElement.lang === "en" ? 1 : 0);
  const original = settings.map((row) => [row[3], row[4] ?? row[3]]);
  const drafts = original.map((pair) => pair.slice());
  custom.innerHTML = `
    <div class="fc-prefs">
      <div class="fc-tabs" role="group" aria-label="示例设置" data-label-en="Sample settings">
        ${settings.map(([zh, en], i) => `<button aria-pressed="${i === 0}">${t(zh, en)}</button>`).join("")}
      </div>
      <div class="fc-editor">
        <div class="fc-code-head"><code></code><button>${reset}${t("恢复示例", "Reset")}</button></div>
        <textarea spellcheck="false" autocomplete="off"></textarea>
        <p id="fc-setting-note"></p>
        <small>${t("可直接试写。内容只在当前页面保留，不运行脚本。", "Edit this example locally. Scripts never run and changes stay on this page.")}</small>
      </div>
    </div>`;
  const area = custom.querySelector("textarea");
  let current = 0;
  function display(index) {
    current = index;
    const row = settings[index];
    custom.querySelector(".fc-code-head code").textContent = row[2];
    custom.querySelector("#fc-setting-note").textContent = row[5 + locale()];
    area.setAttribute("aria-label", row[locale()]);
    area.value = drafts[index][locale()];
    area.classList.toggle("fc-script", index === 2);
  }
  area.oninput = () => {
    drafts[current][locale()] = area.value;
  };
  custom.querySelector(".fc-code-head button").onclick = () => {
    drafts[current][locale()] = original[current][locale()];
    display(current);
    area.focus();
  };
  switchGroup(custom.querySelector(".fc-tabs"), display);
  document.addEventListener("localechange", () => display(current));
  display(0);

  switchGroup(transfer.querySelector(".transfer-direction"), (index) => {
    transfer.classList.toggle("backwards", index === 1);
    transfer.querySelectorAll(".transfer-steps p").forEach((p, i) => (p.hidden = i !== index));
  });
})();
