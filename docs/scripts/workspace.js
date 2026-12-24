(() => {
  "use strict";

  // Local, prewritten examples only. No model, file or terminal calls.
  const paths = {
    chat: "M4 20V6a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3H8z",
    folder: "M2 6a2 2 0 0 1 2-2h5l2.5 3H20a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z",
    columns: "M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM12 4v16",
    merge: "M3 3v18M21 3v18M2 12h8m-3-3 3 3-3 3m15-3h-8m3-3-3 3 3 3",
    arrow: "M9 5l7 7-7 7",
    check: "M4 12.5 9 17l11-11",
    thought: "M9 18h6m-5 3h4M8 15c-.5-2.4-3-3.1-3-6.4a7 7 0 0 1 14 0c0 3.3-2.5 4-3 6.4ZM12 13V9m-2-1 2 2 2-2",
    web: "M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0ZM2.5 12h19M12 2.5c5.6 4.6 5.6 14.4 0 19-5.6-4.6-5.6-14.4 0-19Z",
    file: "M5 2.5h9l5 5V21H5zM14 3v5h5M9 12h6m-6 4h5",
    edit: "M13 3H5v18h14V11M10 15l1-4 8-8 3 3-8 8Z",
    run: "M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM6 9l3 3-3 3m6 0h5",
    pause: "M9 6v12m6-12v12",
    replay: "M4 4v6h6M4 10a8 8 0 1 1 2 8",
    play: "M7 4v16l12-8Z",
    drag: "M9 5v.3M15 5v.3M9 12v.3M15 12v.3M9 19v.3M15 19v.3",
  };
  const icon = (key) => `<svg class="dl-${key}" aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[key]}"/></svg>`;
  const providers = {
    openai: ["GPT-5.4", "openai"],
    gemini: ["Gemini 3 Pro", "gemini-color"],
    qwen: ["Qwen3", "qwen-color"],
    claude: ["Sonnet 4.6", "claude-color"],
    deepseek: ["DeepSeek V4", "deepseek-color"],
    ollama: ["Ollama · 本地", "ollama"],
  };
  const groups = [
    ["openai", "gemini", "qwen"],
    ["claude", "deepseek", "ollama"],
  ];
  const en = () => document.documentElement.lang === "en";
  const t = (pair) => (Array.isArray(pair) ? pair[en() ? 1 : 0] : pair);
  const tx = (zh, english) => (en() ? english : zh);
  const modelName = (key) => (key === "ollama" && en() ? "Ollama · Local" : providers[key][0]);
  const modelIcon = (key) => '<img alt="" width="24" height="24" src="assets/' + providers[key][1] + '.svg">';

  // Source cards hold local excerpts for this example, never a live search.
  const researchNotes = {
    keys: [
      [
        "MDN",
        "KeyboardEvent.key",
        [
          "用按键值区分 E 和 P，再检查是否同时按住了修饰键。",
          "Use the key value to tell E from P and check the modifier keys separately.",
        ],
      ],
      [
        "MDN",
        "KeyboardEvent.metaKey",
        [
          "在 Mac 键盘上，对应的组合键通常使用 Command。",
          "On Mac keyboards, the corresponding shortcuts generally use Command.",
        ],
      ],
      [
        "W3C",
        ["键盘事件与修饰键", "Keyboard events"],
        [
          "测试时还要覆盖焦点位于输入框的情况，避免干扰正常编辑。",
          "Test the shortcuts while editing text to avoid interfering with the focused input.",
        ],
      ],
    ],
    menu: [
      [
        "Inkpad",
        ["导出菜单规范", "Export menu"],
        [
          "菜单项需要显示文件格式，避免用户打开对话框后才知道导出类型。",
          "Show each format in the menu so the reader can pick one before opening a dialog.",
        ],
      ],
      [
        "Inkpad",
        ["产品术语表", "Product glossary"],
        [
          "HTML 和 PDF 始终使用大写，英文操作名称以动词开头。",
          "Keep HTML and PDF uppercase and start English action labels with a verb.",
        ],
      ],
      [
        "Inkpad",
        ["英文文案指南", "English style guide"],
        [
          "成功提示说明文件去向，出错时给出可以重试的操作。",
          "Name the destination in a success message and offer a next step on failure.",
        ],
      ],
    ],
    layout: [
      [
        "MDN",
        "CSS · max-width",
        [
          "对正文栏设置最大宽度，窗口缩小时依然可以随可用空间收窄。",
          "Set a maximum width that still allows the reading column to shrink on small screens.",
        ],
      ],
      [
        "MDN",
        "CSS · line-height",
        [
          "使用无单位的行高，字号变化时行间距也会相应调整。",
          "A unitless line height lets the spacing scale with the font size.",
        ],
      ],
      [
        "Inkpad",
        ["阅读模式样式", "Reading mode"],
        [
          "只在阅读视图调整排版，不覆盖用户选择的字体和字号。",
          "Scope the styles to the reader and preserve the user’s font and size.",
        ],
      ],
    ],
  };
  const reading = {
    tab: ["阅读模式排版", "Reading layout"],
    prompt: ["Inkpad 里读长笔记，正文怎么排版更舒服？", "How can Inkpad make long notes easier to read?"],
    thought: [
      "比较宽屏和窄屏下的行长，再检查字号变化时段落间距是否合适。",
      "Compare wide and narrow layouts, then check paragraph spacing at different font sizes.",
    ],
    notes: "layout",
    headings: {
      openai: ["正文居中，限制行宽", "Center the reading column"],
      gemini: ["从宽屏切到窄屏", "From wide to narrow"],
      qwen: ["行距跟着字号走", "Scale spacing with font size"],
    },
    answers: {
      openai: [
        "把正文栏的最大宽度设为 68ch，行高从 1.4 调到 1.75。宽屏上读完一行后，更容易找到下一行的开头。",
        "Limit the reading column to 68ch and raise the line height from 1.4 to 1.75. On a wide display it’s easier to find the next line.",
      ],
      gemini: [
        "宽屏上把阅读区居中，最长一行控制在 68ch。窗口变窄时，让正文随窗口一起收缩，保留两侧的内边距。",
        "Center the column on wide screens and cap its width at 68ch. Let the text shrink with the window and keep the side padding.",
      ],
      qwen: [
        "保留读者选定的字号，用 1.75 倍行高给文字留出间距。可以用一篇中英文混排的笔记对照调整前后的效果。",
        "Keep the reader’s font size and use a line height of 1.75. Try the new spacing on a note with mixed scripts.",
      ],
    },
    table: [
      [
        ["排版", "Layout"],
        ["调整前", "Before"],
        ["调整后", "After"],
      ],
      [["最大宽度", "Max width"], "100%", "68ch"],
      [["行高", "Line height"], "1.4", "1.75"],
    ],
  };
  const chat = {
    openai: {
      tab: ["导出快捷键", "Export keys"],
      prompt: [
        "给 Inkpad 设计一组导出快捷键，整理成表格。",
        "Suggest export shortcuts for Inkpad and put them in a table.",
      ],
      thought: [
        "先检查常用的保存快捷键，再区分 HTML 与 PDF 两种格式，兼顾 Windows、Linux 和 macOS。",
        "Keep Save intact, separate HTML and PDF, and include Windows, Linux and macOS.",
      ],
      notes: "keys",
      heading: ["两种格式，各有一个快捷键", "A shortcut for each format"],
      answer: [
        "保留原来的保存键。两种导出操作共用一组修饰键，只换最后一个字母。把快捷键标在菜单右侧，第一次使用时也容易找到。",
        "Keep the Save shortcut. Use the same modifiers for both formats and change only the last letter. Show the shortcuts alongside the menu labels.",
      ],
      table: [
        [["操作", "Action"], "Windows / Linux", "macOS"],
        [["导出 HTML", "Export HTML"], "Ctrl + Shift + E", "⌘ ⇧ E"],
        [["导出 PDF", "Export PDF"], "Ctrl + Shift + P", "⌘ ⇧ P"],
      ],
    },
    gemini: {
      tab: ["导出菜单", "Export menu"],
      prompt: ["给 Inkpad 写一组简洁的导出菜单文案。", "Write concise export menu labels for Inkpad."],
      thought: [
        "把操作和格式都写清楚，避免两个选项只靠图标区分。",
        "Make the action and format clear without relying on icons.",
      ],
      notes: "menu",
      heading: ["把格式写进菜单项", "Put the format in the label"],
      answer: [
        "在「文件」菜单下并列放两个导出选项。一个用于发布到网页，另一个适合打印或分享。打开保存对话框的操作可以用省略号结尾。",
        "Place two export actions in the File menu. HTML is useful for the web, while PDF suits printing and sharing. Use an ellipsis when a dialog follows.",
      ],
      table: [
        [
          ["格式", "Format"],
          ["菜单项", "Menu label"],
          ["用途", "Use"],
        ],
        ["HTML", ["导出为 HTML…", "Export as HTML…"], ["网页发布", "Web"]],
        ["PDF", ["导出为 PDF…", "Export as PDF…"], ["打印与分享", "Print"]],
      ],
    },
    qwen: {
      tab: ["英文提示", "UI copy"],
      prompt: ["帮我润色 Inkpad 导出后的英文提示。", "Polish Inkpad’s English export messages."],
      thought: [
        "成功时说明文件保存在哪里，失败时给用户一个具体的下一步。",
        "Name the saved file on success and offer a next step when saving fails.",
      ],
      notes: "menu",
      heading: ["让提示告诉用户下一步", "Give the reader a next step"],
      answer: [
        "导出完成后直接显示文件名，再给一个打开文件夹的入口。如果目标目录不可写，就请用户选择其他位置后重试。",
        "Show the filename and a way to open its folder after export. If the destination is unavailable, invite the user to pick another folder.",
      ],
      table: [
        [
          ["状态", "State"],
          ["英文提示", "Message"],
          ["操作", "Action"],
        ],
        [["成功", "Success"], "Saved notes.pdf", "Open folder"],
        [["失败", "Failure"], "Couldn’t save file", "Choose folder"],
      ],
    },
  };
  const code = {
    claude: {
      tab: ["添加快捷键", "Add shortcuts"],
      prompt: ["为 HTML 和 PDF 添加导出快捷键，跑一遍测试。", "Add HTML and PDF export shortcuts and run the tests."],
      file: "src/shortcuts.ts",
      first: 8,
      lines: [
        " export const shortcuts = {",
        '   "Mod-s": saveDocument,',
        '-  "Mod-e": exportDraft,',
        '+  "Mod-Shift-e": () => exportAs("html"),',
        '+  "Mod-Shift-p": () => exportAs("pdf"),',
        " };",
      ],
      tests: [
        ["shortcuts", 4],
        ["export", 4],
      ],
      result: ["已绑定两个导出操作，原有的保存键保持不变。", "Added both export bindings and kept the Save shortcut."],
    },
    deepseek: {
      tab: ["文件名修复", "Filename fix"],
      prompt: ["导出 notes.v2.md 时，请保留文件名里的 v2。", "Keep the version number when exporting notes.v2.md."],
      file: "src/export.ts",
      first: 17,
      lines: [
        " function pdfName(file: string) {",
        '-  const base = file.split(".")[0];',
        '+  const base = file.replace(/\\.md$/i, "");',
        '   return base + ".pdf";',
        " }",
      ],
      tests: [
        ["filenames", 5],
        ["export", 4],
      ],
      result: [
        "现在只替换末尾的扩展名，导出结果为 notes.v2.pdf。",
        "Only the final extension changes. The output is notes.v2.pdf.",
      ],
    },
    ollama: {
      tab: ["发布清单", "Release checklist"],
      prompt: ["用本地模型把这次导出功能的验收项写进发布清单。", "Use a local model to update our export checklist."],
      file: "RELEASE.md",
      first: 12,
      lines: [
        " ## Export",
        "- [ ] Check export",
        "+ [ ] Check HTML and PDF shortcuts",
        "+ [ ] Keep versions in filenames",
        "+ [ ] Verify both menu labels",
      ],
      tests: [
        ["docs", 3],
        ["export", 4],
      ],
      result: ["已补上快捷键、文件名和菜单文案三项检查。", "Added checks for key bindings, filenames and labels."],
    },
  };
  const readerCode = {
    claude: {
      file: "src/reader.css",
      first: 24,
      lines: [
        " .reader {",
        "-  line-height: 1.4;",
        "+  max-width: 68ch;",
        "+  margin-inline: auto;",
        "+  line-height: 1.75;",
        " }",
      ],
      tests: [
        ["reader", 6],
        ["layout", 2],
      ],
      result: [
        "已调整阅读区的行宽和行距，保留原来的字号。",
        "Updated the line width and spacing without changing the font size.",
      ],
    },
    deepseek: {
      file: "src/reader.css",
      first: 24,
      lines: [" .reader {", "-  width: 68ch;", "+  width: min(100%, 68ch);", "+  line-height: 1.75;", " }"],
      tests: [
        ["reader", 6],
        ["resize", 4],
      ],
      result: [
        "窄窗口下阅读区会自动收窄，宽屏上仍保持 68ch。",
        "The column now shrinks on narrow screens and stays at 68ch on wide ones.",
      ],
    },
    ollama: {
      file: "src/theme.css",
      first: 51,
      lines: [" .reader {", "-  line-height: 22px;", "+  line-height: 1.75;", "+  max-width: 68ch;", " }"],
      tests: [
        ["theme", 3],
        ["reader", 6],
      ],
      result: ["行高改用相对值，调整字号时行距也会跟着变化。", "Line spacing now adapts to the reader’s font size."],
    },
  };

  function mount(root) {
    const one = (selector) => root.querySelector(selector);
    const all = (selector) => [...root.querySelectorAll(selector)];
    const preference = ["openai", "claude"];
    const tabs = [0, 0];
    const playerText = () => t(tabs[0] ? reading.answers[preference[0]] : chat[preference[0]].answer);
    const compact = matchMedia("(max-width: 720px)");
    let selected = 0,
      split = true,
      ratio = 50;

    function panel(side) {
      return `<div class="dl-pane" id="dl-pane-${side}" data-pane="${side}">
        <div class="dl-tabs">
          ${[0, 1].map((i) => `<button type="button" data-tab="${i}"></button>`).join("")}
        </div>
        <div class="dl-scroll">
          <div class="dl-inner">
            <div class="dl-prompt"></div>
            <div class="dl-author">
              <button type="button" class="dl-model"></button>
              <div class="dl-models"></div>
              ${side === 0 ? `<button data-play type="button">${icon("pause")}${icon("play")}${icon("replay")}</button>` : ""}
            </div>
            <div class="dl-tools"></div>
            ${
              side === 0
                ? `
              <div class="dl-heading"></div>
              <div class="ink-tail"></div>
              <div class="dl-grid"></div>`
                : `
              <div class="dl-result"></div>`
            }
          </div>
        </div>
      </div>`;
    }
    root.innerHTML = `
      <div class="dl-window">
        <div class="dl-top">
          <span class="dl-brand"><img width="20" height="20" src="assets/brand.svg" alt="">RikkaHub</span>
          <span class="dl-demo"></span>
          <button class="dl-split" type="button"></button>
        </div>
        <div class="dl-containers">
          <button type="button" data-pane-tab="0" aria-controls="dl-pane-0">${icon("chat")}<span></span></button>
          <button type="button" data-pane-tab="1" aria-controls="dl-pane-1">${icon("folder")}<span></span></button>
        </div>
        <div class="dl-panes">
          ${panel(0)}
          <div class="dl-resizer" role="separator" tabindex="0" aria-orientation="vertical" aria-valuemin="32" aria-valuemax="68" aria-controls="dl-pane-0">${icon("drag")}</div>
          ${panel(1)}
        </div>
      </div>`;
    const panes = all(".dl-pane");
    const slider = one(".dl-resizer");

    function layout() {
      const both = split && !compact.matches;
      root.classList.toggle("dl-both", both);
      one(".dl-split").hidden = compact.matches;
      one(".dl-split").setAttribute("aria-pressed", String(both));
      one(".dl-split").innerHTML = both
        ? icon("merge") + tx("合并分栏", "Merge panes")
        : icon("columns") + tx("左右分栏", "Split view");
      slider.hidden = !both;
      slider.setAttribute("aria-label", tx("拖动调整分栏宽度", "Resize panes"));
      slider.title = tx("拖动调节宽度，双击恢复等宽", "Drag to resize. Double-click to reset.");
      all("[data-pane-tab]").forEach((btn, i) => {
        panes[i].hidden = !both && i !== selected;
        btn.setAttribute("aria-pressed", String(!panes[i].hidden));
        btn.title = both ? tx("单独查看此栏", "Focus this pane") : tx("切换标签", "Switch tab");
      });
      const keys = preference.filter((_, i) => !panes[i].hidden).join(",");
      if (root.dataset.activeModels !== keys) root.dataset.activeModels = keys;
    }

    function resize(value) {
      ratio = Math.min(68, Math.max(32, Math.round(value)));
      one(".dl-window").style.setProperty("--left", ratio + "%");
      slider.setAttribute("aria-valuenow", String(ratio));
    }
    function drag(event) {
      const box = one(".dl-panes").getBoundingClientRect();
      resize(((event.clientX - box.left) * 100) / box.width);
    }
    slider.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      slider.setPointerCapture(event.pointerId);
      root.classList.add("dl-resizing");
    });
    slider.addEventListener("pointermove", (event) => {
      if (slider.hasPointerCapture(event.pointerId)) drag(event);
    });
    slider.addEventListener("lostpointercapture", () => root.classList.remove("dl-resizing"));
    slider.addEventListener("dblclick", () => resize(50));
    slider.addEventListener("keydown", (event) => {
      const targets = { ArrowLeft: ratio - 2, ArrowRight: ratio + 2, Home: 32, End: 68, Enter: 50 };
      if (!(event.key in targets)) return;
      event.preventDefault();
      resize(targets[event.key]);
    });

    function tool(symbol, title, meta, content, isOpen = false) {
      return `<details class="dl-tool" ${isOpen ? "open" : ""}>
        <summary>${icon(symbol)}<span class="dl-title">${title}</span>
        <span class="dl-meta">${meta}</span>${icon("arrow")}</summary>
        <div class="dl-toolbody">${content}</div>
      </details>`;
    }

    function research(ex) {
      const notes = researchNotes[ex.notes];
      const items = notes
        .map(
          ([name, title, description]) =>
            `<details class="dl-source"><summary><small>${name}</small>
          <span>${t(title)}</span>${icon("arrow")}</summary>
          <p>${t(description)}</p></details>`,
        )
        .join("");
      const detail = `<div class="dl-sources">${items}</div>`;
      const badges = ex.notes === "menu" ? "" : '<span class="dl-sites" aria-hidden="true"><i>M</i><i>W</i></span>';
      const searchLabel = ex.notes === "menu" ? tx("查阅资料", "Project references") : tx("联网搜索", "Web search");
      return (
        tool(
          "thought",
          tx("思考过程", "Reasoning"),
          tx("用时 3 秒", "3s"),
          `<div class="dl-thought-note">${t(ex.thought)}</div>`,
        ) + tool("web", searchLabel, badges + tx("3 个来源", "3 sources"), detail)
      );
    }

    function diff(ex, editing) {
      let n = ex.first;
      const lines = ex.lines
        .filter((line) => editing || !line.startsWith("+"))
        .map((line) => {
          const sign = line[0];
          const number = n;
          if (!editing || sign !== "-") n++;
          const kind = !editing ? "" : sign === "+" ? "dl-add" : sign === "-" ? "dl-remove" : "";
          return `<div class="${kind}"><i>${number}</i><span>${editing ? sign : " "}</span><code>${line.slice(1)}</code></div>`;
        });
      return `<div class="dl-code">${lines.join("")}</div>`;
    }

    function coding(ex, total) {
      const path = `<span class="dl-path">${ex.file}</span>`;
      const changes = `<span class="dl-count">+${ex.lines.filter((row) => row[0] === "+").length}</span><span class="dl-delete">−1</span>`;
      const output = ex.tests
        .map(([name, count]) => `<div><span>✓</span> tests/${name}.test.ts (${count})</div>`)
        .join("");
      const terminal = `<div class="dl-terminal"><div>$ npm test</div>${output}<div><span>${total} passed</span> · 0 failed</div></div>`;
      return (
        tool("file", tx("读取文件", "Read file") + path, tx("1 秒", "1s"), diff(ex, false)) +
        tool("edit", tx("编辑文件", "Edit file") + path, changes, diff(ex, true), true) +
        tool("run", tx("执行命令", "Run command") + '<span class="dl-path">npm test</span>', tx("5 秒", "5s"), terminal)
      );
    }

    function drawModel(side) {
      const pane = panes[side],
        active = preference[side];
      const keys = groups[side];
      const avatar = pane.querySelector(".dl-model");
      avatar.innerHTML = `${modelIcon(active)}<span><strong>${modelName(active)}</strong><small>${side === 0 ? tx("对话", "Chat") : tx("Pi 工作区", "Pi workspace")}</small></span>`;
      avatar.title = tx("切换到下一个模型示例", "Preview the next model");
      avatar.dataset.nextModel = keys[(keys.indexOf(active) + 1) % keys.length];
      const group = pane.querySelector(".dl-models");
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", tx("切换模型示例", "Switch example model"));
      if (!group.children.length)
        group.innerHTML = keys
          .map((key) => `<button type="button" data-model="${key}">${modelIcon(key)}</button>`)
          .join("");
      [...group.children].forEach((button, i) => {
        button.title = tx("切换示例 · ", "Preview · ") + modelName(keys[i]);
        button.setAttribute("aria-label", button.title);
        button.setAttribute("aria-pressed", String(keys[i] === active));
      });
      pane.dataset.providerKey = active;
    }

    function drawPanel(side) {
      const pane = panes[side],
        key = preference[side];
      const main = side ? code[key] : chat[key];
      const reader = side ? readerCode[key] : reading;
      const ex = tabs[side] ? reader : main;
      const titles = [t(main.tab), side ? tx("优化阅读模式", "Reading mode") : t(reading.tab)];
      pane.querySelectorAll("[data-tab]").forEach((button, i) => {
        button.textContent = titles[i];
        button.setAttribute("aria-pressed", String(tabs[side] === i));
      });
      pane.querySelector(".dl-prompt").textContent = ex.prompt
        ? t(ex.prompt)
        : tx(
            "帮我优化阅读模式的行宽和行距，跑一遍测试。",
            "Adjust the width and line spacing in reading mode. Run the tests.",
          );
      drawModel(side);
      const tools = pane.querySelector(".dl-tools");
      if (side) {
        const total = ex.tests.reduce((n, entry) => n + entry[1], 0);
        tools.innerHTML = coding(ex, total);
        pane.querySelector(".dl-result").innerHTML =
          `<strong>${icon("check")}${total}${tx(" 项测试全部通过", " tests passed")}</strong><span>${t(ex.result)}</span>`;
      } else {
        tools.innerHTML = research(ex);
        pane.querySelector(".dl-heading").textContent = t(tabs[0] ? reading.headings[key] : ex.heading);
        pane.querySelector(".dl-grid").innerHTML = `<table>${ex.table
          .map((row, i) => {
            const cell = i ? "td" : "th";
            return "<tr>" + row.map((item) => `<${cell}>${t(item)}</${cell}>`).join("") + "</tr>";
          })
          .join("")}</table>`;
      }
      pane.querySelector(".dl-scroll").scrollTop = 0;
    }

    function translate() {
      one(".dl-demo").textContent = tx("交互示例", "Interactive preview");
      one('[data-pane-tab="0"] span').textContent = tx("对话", "Chat");
      one('[data-pane-tab="1"] span').textContent = tx("Inkpad 工作区", "Inkpad workspace");
      drawPanel(0);
      drawPanel(1);
      layout();
    }
    resize(50);
    translate();
    const player = window.RikkaPlayback?.createPlayer(panes[0], { text: playerText });
    function refreshStream() {
      if (!player) one(".ink-tail").textContent = playerText();
      else if (window.RikkaPlayback.reduced.matches) player.showFull();
      else player.start();
    }
    if (!player) {
      one("[data-play]").hidden = true;
      refreshStream();
    }

    // A provider picked outside the window opens its own example. A model
    // change inside the window keeps the current topic. Never cycle on a timer.
    function choose(side, key, topic) {
      if (!groups[side].includes(key)) return;
      selected = side;
      tabs[side] = topic;
      preference[side] = key;
      drawPanel(side);
      layout();
      if (!side) refreshStream();
      else if (!window.RikkaPlayback?.reduced.matches) {
        one(".dl-result").animate(
          [
            { opacity: 0.25, transform: "translateY(4px)" },
            { opacity: 1, transform: "translateY(0)" },
          ],
          { duration: 265 },
        );
      }
    }
    document.addEventListener("demo-provider", (event) => {
      const key = event.detail?.key;
      const side = groups.findIndex((list) => list.includes(key));
      if (side >= 0) choose(side, key, 0);
    });
    root.addEventListener("click", (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      if (button.classList.contains("dl-split")) {
        split = !split;
        layout();
        return;
      }
      if (button.hasAttribute("data-pane-tab")) {
        selected = Number(button.dataset.paneTab);
        if (!compact.matches) split = false;
        layout();
        return;
      }
      const pane = button.closest(".dl-pane");
      if (!pane) return;
      const side = Number(pane.dataset.pane);
      selected = side;
      if (button.hasAttribute("data-tab")) choose(side, preference[side], Number(button.dataset.tab));
      else choose(side, button.dataset.model ?? button.dataset.nextModel, tabs[side]);
    });
    root.addEventListener("pointerdown", (event) => {
      const pane = event.target.closest(".dl-pane");
      if (pane) selected = Number(pane.dataset.pane);
    });
    document.addEventListener("localechange", translate);
    compact.addEventListener("change", layout);
  }

  const root = document.getElementById("desk-live");
  if (root) mount(root);
})();
