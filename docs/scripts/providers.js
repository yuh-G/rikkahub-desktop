(() => {
  const root = document.querySelector("#flow-provider");
  if (!root) return;

  // Illustrative settings only. Addresses are displayed as text, never fetched.
  const t = (zh, en) => `<span data-en="${en}">${zh}</span>`;
  const logo = (name) => `<img src="assets/${name}.svg" width="22" height="22" alt="">`;
  const icon = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
  const compatible = t("OpenAI 兼容", "OpenAI compatible");
  const providers = [
    {
      name: "OpenAI",
      icon: "openai",
      note: t("OpenAI 官方 API", "OpenAI API"),
      formats: [
        ["Chat Completions", "https://api.openai.com/v1", "/chat/completions"],
        ["Responses", "https://api.openai.com/v1", "/responses"],
      ],
      models: [
        ["GPT-5.4", "gpt-5.4"],
        ["GPT-5.4 mini", "gpt-5.4-mini"],
        ["GPT-5.4 nano", "gpt-5.4-nano"],
      ],
    },
    {
      name: "Anthropic",
      icon: "claude-color",
      note: t("Claude 原生 API", "Claude API"),
      formats: [["Anthropic Messages", "https://api.anthropic.com/v1", "/messages"]],
      models: [
        ["Claude Sonnet 4.6", "claude-sonnet-4-6"],
        ["Claude Opus 4.6", "claude-opus-4-6"],
        ["Claude Haiku 4.5", "claude-haiku-4-5"],
      ],
    },
    {
      name: "Gemini",
      icon: "gemini-color",
      note: "Google AI Studio",
      formats: [
        ["Google Gemini", "https://generativelanguage.googleapis.com/v1beta", "/models/{model}:generateContent"],
        ["OpenAI", "https://generativelanguage.googleapis.com/v1beta/openai", "/chat/completions"],
      ],
      models: [
        ["Gemini 3.1 Pro", "gemini-3.1-pro-preview"],
        ["Gemini 3 Flash", "gemini-3-flash-preview"],
        ["Gemini 2.5 Pro", "gemini-2.5-pro"],
      ],
    },
    {
      name: "DeepSeek",
      icon: "deepseek-color",
      note: t("DeepSeek 官方 API", "DeepSeek API"),
      formats: [
        [compatible, "https://api.deepseek.com/v1", "/chat/completions"],
        ["Anthropic", "https://api.deepseek.com/anthropic", "/v1/messages"],
      ],
      models: [
        ["DeepSeek V4 Pro", "deepseek-v4-pro"],
        ["DeepSeek V4.1 Flash", "deepseek-flash"],
      ],
    },
    {
      name: "Qwen",
      icon: "qwen-color",
      note: t("阿里云百炼", "Alibaba Cloud Model Studio"),
      formats: [
        [compatible, "https://dashscope.aliyuncs.com/compatible-mode/v1", "/chat/completions"],
        ["Anthropic", "https://dashscope.aliyuncs.com/apps/anthropic", "/v1/messages"],
      ],
      models: [
        ["Qwen3 Max", "qwen3-max"],
        ["Qwen Plus", "qwen-plus"],
        ["Qwen Flash", "qwen-flash"],
      ],
    },
    {
      name: "Ollama",
      icon: "ollama",
      note: t("本地模型", "Local models"),
      formats: [[compatible, "http://localhost:11434/v1", "/chat/completions"]],
      models: [
        ["Qwen3 8B", "qwen3:8b", "qwen-color"],
        ["DeepSeek R1 8B", "deepseek-r1:8b", "deepseek-color"],
      ],
    },
    {
      name: "GitHub Copilot",
      short: "Copilot",
      icon: "github",
      note: t("订阅登录", "Subscription"),
      models: [
        ["GPT-5.4", "gpt-5.4", "openai"],
        ["Claude Sonnet 4.6", "claude-sonnet-4-6", "claude-color"],
        ["Gemini 3.1 Pro", "gemini-3.1-pro-preview", "gemini-color"],
      ],
    },
  ];

  function connection({ formats }, index) {
    if (!formats)
      return `
      <div class="fp-label">${t("连接方式", "Connection")}</div>
      <div class="fp-static">${logo("github")}${t("GitHub 账号授权", "GitHub account authorization")}</div>
      <div class="fp-label">${t("可用模型", "Available models")}</div>
      <div class="fp-address">${t("由 Copilot 订阅决定，无需填写 API Key。", "Included with your Copilot plan. No API key needed.")}</div>`;
    const format =
      formats.length === 1
        ? `<div class="fp-static">${formats[0][0]}</div>`
        : `<div class="fp-formats" role="group" aria-label="API 格式" data-label-en="API format">
        ${formats
          .map(
            ([label], i) => `<label>
          <input type="radio" name="fp-api-${index}" value="${i}" ${i ? "" : "checked"}><span>${label}</span>
        </label>`,
          )
          .join("")}
      </div>`;
    return `<div class="fp-label">${t("API 格式", "API format")}</div>${format}
      <div class="fp-label">Base URL</div>
      <div class="fp-address" aria-live="polite">${icon("M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7")}
        <span>${formats[0][1]}</span>
      </div>
      <div class="fp-endpoint">${t("端点", "Endpoint")} <code>${formats[0][2]}</code></div>`;
  }

  root.innerHTML = `<div class="fp-layout">
    <div class="fp-rail" role="group" aria-label="供应商" data-label-en="Providers">
      <div class="fp-heading">${t("供应商", "Providers")}</div>
      ${providers
        .map(
          (p, i) => `
        ${p.formats ? "" : `<div class="fp-subtitle">${t("订阅", "Subscriptions")}</div>`}
        <button type="button" aria-label="${p.name}" aria-pressed="${!i}" aria-controls="fp-pane-${i}">
          ${logo(p.icon)}<span>${p.short || p.name}</span><i></i>
        </button>`,
        )
        .join("")}
    </div>
    ${providers
      .map(
        (p, i) => `
      <div class="fp-pane" id="fp-pane-${i}" ${i ? "hidden" : ""}>
        <div class="fp-head">${logo(p.icon)}
          <div><strong>${p.name}</strong><small>${p.note}</small></div>
          <label class="fp-enable">${t("启用", "Enable")}<input type="checkbox" role="switch"
            aria-label="启用 ${p.name}" data-label-en="Enable ${p.name}" ${i === 4 || i === 6 ? "" : "checked"}><i></i></label>
        </div>
        <div class="fp-connection">${connection(p, i)}</div>
        <div class="fp-models">
          <div class="fp-heading">${t("模型列表", "Models")}<small aria-live="polite"></small>
            <button type="button"><span>${t("全选", "Select all")}</span><span hidden>${t("取消全选", "Deselect all")}</span></button>
          </div>
          ${p.models
            .map(
              ([name, id, glyph], n) => `
            <label class="fp-model"><input type="checkbox" aria-label="${name}" ${n < p.models.length - 1 ? "checked" : ""}>
              <i>${icon("m5 12 4 4 10-10")}</i>${logo(glyph || p.icon)}
              <span class="fp-name">${name}<small>${id}</small></span>
              <span class="fp-tags">${t("工具", "Tools")}${t("推理", "Reasoning")}</span>
            </label>`,
            )
            .join("")}
        </div>
      </div>`,
      )
      .join("")}
  </div>`;

  const buttons = [...root.querySelectorAll(".fp-rail button")];
  const panes = [...root.querySelectorAll(".fp-pane")];
  function select(index) {
    panes.forEach((pane, i) => {
      pane.hidden = i !== index;
      buttons[i].setAttribute("aria-pressed", String(i === index));
    });
  }
  panes.forEach((pane, i) => {
    const button = buttons[i];
    const models = [...pane.querySelectorAll(".fp-model input")];
    const toggleAll = pane.querySelector(".fp-models button");
    function update() {
      const enabled = pane.querySelector(".fp-enable input").checked;
      button.classList.toggle("fp-enabled", enabled);
      const count = models.filter((input) => input.checked).length;
      pane.querySelector(".fp-heading small").textContent = `${count} / ${models.length}`;
      toggleAll.firstElementChild.hidden = count === models.length;
      toggleAll.lastElementChild.hidden = count !== models.length;
    }
    button.onclick = () => select(i);
    button.onkeydown = (event) => {
      const dir = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
      if (!dir) return;
      event.preventDefault();
      const next = (i + dir + panes.length) % panes.length;
      select(next);
      buttons[next].focus();
    };
    toggleAll.onclick = () => {
      const check = models.some((input) => !input.checked);
      models.forEach((input) => {
        input.checked = check;
      });
      update();
    };
    pane.onchange = ({ target }) => {
      if (target.type === "radio") {
        const [, base, path] = providers[i].formats[target.value];
        pane.querySelector(".fp-address span").textContent = base;
        pane.querySelector(".fp-endpoint code").textContent = path;
      } else update();
    };
    update();
  });
})();
