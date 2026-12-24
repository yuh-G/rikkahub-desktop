(() => {
  const $ = (s) => document.querySelector(s);
  const all = (s) => [...document.querySelectorAll(s)];
  const header = $("#navigation"),
    menu = $("#nav-btn");
  function menuOpen(open) {
    header.classList.toggle("expanded", open);
    menu.setAttribute("aria-expanded", String(open));
  }
  menu.addEventListener("click", () => {
    const opening = !header.classList.contains("expanded");
    menuOpen(opening);
    if (opening) $("#nav-items a").focus({ preventScroll: true });
  });
  document.addEventListener("click", (e) => {
    if (!menu.contains(e.target)) menuOpen(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && header.classList.contains("expanded")) {
      menuOpen(false);
      menu.focus();
    }
  });
  document.addEventListener("focusin", (e) => {
    if (!header.contains(e.target)) menuOpen(false);
  });
  const elevate = () => header.classList.toggle("raised", window.scrollY > 14);
  window.addEventListener("scroll", elevate, { passive: true });
  elevate();

  window.RikkaPlayback.createPlayer($(".stream-demo"), {
    text: () =>
      document.documentElement.lang === "en"
        ? "The prototype is ready for a first read. Start with a long technical note, then split the view. Keep the source on the left and the preview on the right.\n\nTry scrolling up while a response is still coming in. You should be able to hold your place, compare an earlier result and return when you are ready. The scroll position belongs to the reader.\n\nNow switch to the project tab. Ask Pi to add an export shortcut and run the tests. While it works, send a second instruction to keep the version number in the exported file name.\n\nFinally, check the diff. The only part that should disappear is the last extension. A file named draft.v2.md should export as draft.v2.pdf.\n\nSave a short note explaining the change. The next person reading the history can see the original request, the decision and the exact line that changed."
        : "我会把这次阅读体验分成三步来验收。先打开一篇带代码、表格和引用的长文，把原文放到左栏，右栏留给助手。这样查证每一个结论时，目光只需要在两栏之间移动。\n\n等回答写到第三段，试着向上滚动，回到第一段读一遍。新内容还在继续，阅读位置应该留在你停下的地方。等你想看最新进展，再回到底部。\n\n然后切到项目标签，交给 Pi 一个具体任务：为导出功能增加快捷键，顺手跑一遍测试。它在工作时，还可以补上一句，文件名里的版本号也要保留。\n\n最后打开修改对比。导出时只应该去掉末尾的扩展名，所以 notes.v2.md 要变成 notes.v2.pdf。每一行新代码，都能和刚才讨论过的需求对照起来。\n\n把这段讨论保存下来。以后再回到这里，最初的需求、当时的决定和对应的修改，依然在同一份记录里。",
  });
  const groups = (selector, panelSelector) => {
    const buttons = all(selector),
      panes = all(panelSelector);
    function activate(index) {
      buttons.forEach((b, i) => {
        b.setAttribute("aria-pressed", String(index === i));
        panes[i].hidden = index !== i;
      });
    }
    buttons.forEach((button, i) => {
      button.addEventListener("click", () => activate(i));
      button.addEventListener("keydown", (e) => {
        if (!["ArrowRight", "ArrowLeft"].includes(e.key)) return;
        e.preventDefault();
        const n = (i + buttons.length + (e.key === "ArrowRight" ? 1 : -1)) % buttons.length;
        activate(n);
        buttons[n].focus();
      });
    });
  };
  groups(".editor-tabs button", ".prompt-item");
  groups(".connect-tabs button", ".connect-example");

  // Keep separate drafts in memory. The examples never touch app data or a provider.
  for (const input of all(".prompt-item textarea")) {
    const defaults = { en: input.dataset.example, zh: input.defaultValue };
    const drafts = { ...defaults };
    let lang;
    const load = () => {
      if (lang) drafts[lang] = input.value;
      lang = document.documentElement.lang === "en" ? "en" : "zh";
      input.value = drafts[lang];
    };
    load();
    input.closest(".prompt-item").querySelector("button").onclick = () => {
      input.value = drafts[lang] = defaults[lang];
      input.focus();
    };
    document.addEventListener("localechange", load);
  }

  // The hero and the live workspace share one selection, including mobile pane changes.
  const workspace = $("#desk-live");
  const providers = all("[data-provider]");
  if (providers.length) {
    const sync = () => {
      const keys = (workspace.dataset.activeModels || "").split(",");
      for (const el of providers) {
        el.setAttribute("aria-pressed", String(keys.includes(el.dataset.provider)));
      }
      document.dispatchEvent(new CustomEvent("modelselect"));
    };
    new MutationObserver(sync).observe(workspace, { attributes: true, attributeFilter: ["data-active-models"] });
    providers.forEach((el) =>
      el.addEventListener("click", () => {
        document.dispatchEvent(new CustomEvent("demo-provider", { detail: { key: el.dataset.provider } }));
        const { top } = workspace.getBoundingClientRect();
        if (top > innerHeight - 300) workspace.scrollIntoView({ block: "start" });
      }),
    );
    sync();
  }
  const reveal = new IntersectionObserver(
    (entries) => {
      for (const entry of entries)
        if (entry.isIntersecting) {
          entry.target.classList.remove("waiting");
          reveal.unobserve(entry.target);
        }
    },
    { rootMargin: "0px 0px 140px" },
  );
  if (!window.RikkaPlayback.reduced.matches)
    for (const section of all(".chapter")) {
      if (section.getBoundingClientRect().top > innerHeight) section.classList.add("waiting");
      reveal.observe(section);
    }
})();
