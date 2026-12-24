(() => {
  const tabs = [...document.querySelectorAll(".connect-tabs [data-tab]")];
  const index = tabs.findIndex((tab) => tab.dataset.tab === "gateway");
  const slot = document.querySelectorAll(".connect-example")[index]?.querySelector(".endpoints");
  if (!slot) return;

  // A fictional model on a multi-protocol gateway. Only render the request;
  // the provider, credentials and network stack are never accessed.
  const paths = {
    openai: "/v1/chat/completions",
    claude: "/v1/messages",
    google: "/v1beta/models/inkpad-chat:generateContent",
  };
  const text = (zh, en) => `<span data-en="${en}">${zh}</span>`;
  const icon = (d) => `<svg class="s-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="${d}"/></svg>`;
  const choice = (group, value, label, checked = false) => `
    <label><input type="radio" name="gw-${group}" value="${value}" ${checked ? "checked" : ""}>
      <span>${label}</span>
    </label>`;
  const demo = document.createElement("div");
  demo.className = "gateway-demo";
  demo.innerHTML = `
    <div class="gw-heading">
      ${icon("M6 8v8m12-8v2a3 3 0 0 1-3 3H9a3 3 0 0 0-3 3M3 5a3 3 0 1 0 6 0 3 3 0 1 0-6 0M15 5a3 3 0 1 0 6 0 3 3 0 1 0-6 0M3 19a3 3 0 1 0 6 0 3 3 0 1 0-6 0")}
      <strong>inkpad-chat</strong>${text("示例模型", "Sample model")}
      <button type="button" class="gw-reset">
        ${icon("M4 4v6h6M4 10a8.5 8.5 0 1 1 1.8 8")}${text("重置", "Reset")}
      </button>
    </div>
    <div class="gw-field" role="group" aria-labelledby="gw-route">
      <span id="gw-route">${text("连接方式", "Route")}</span>
      <div class="gw-choices">
        ${choice("route", "direct", text("供应商直连", "Direct"))}
        ${choice("route", "gateway", text("自建网关", "Gateway"), true)}
      </div>
    </div>
    <div class="gw-field" role="group" aria-labelledby="gw-protocol">
      <span id="gw-protocol">${text("协议", "Protocol")}</span>
      <div class="gw-choices">
        ${choice("protocol", "openai", "OpenAI", true)}
        ${choice("protocol", "claude", "Anthropic")}
        ${choice("protocol", "google", "Gemini")}
      </div>
      <div class="gw-inherited" hidden>OpenAI · ${text("沿用供应商设置", "Provider default")}</div>
    </div>
    <div class="gw-url" aria-live="polite" aria-atomic="true">
      <b>POST</b><code><span></span><wbr><strong></strong></code>
    </div>
    <details>
      <summary>${icon("m7 10 5 5 5-5")}${text("请求头示例", "Sample headers")}</summary>
      <code>Content-Type: application/json</code>
      <code class="gw-version" hidden>anthropic-version: 2023-06-01</code>
      <code>X-Project: Inkpad</code>
    </details>
    <small>${text("仅供预览，不发送请求。", "Preview only. No requests are sent.")}</small>`;
  slot.replaceWith(demo);

  const get = (selector) => demo.querySelector(selector);
  const details = get("details");
  const reset = get(".gw-reset");
  function render() {
    const direct = get("[name=gw-route]:checked").value === "direct";
    const selected = get("[name=gw-protocol]:checked").value;
    const protocol = direct ? "openai" : selected;
    get("#gw-protocol + .gw-choices").hidden = direct;
    get(".gw-inherited").hidden = !direct;
    get(".gw-url span").textContent = direct ? "https://api.example" : "https://gateway.example";
    get(".gw-url strong").textContent = paths[protocol];
    get(".gw-version").hidden = protocol !== "claude";
    reset.disabled = !direct && selected === "openai" && !details.open;
  }
  demo.addEventListener("change", render);
  details.addEventListener("toggle", render);
  reset.addEventListener("click", () => {
    demo.querySelectorAll("input").forEach((input) => {
      input.checked = input.defaultChecked;
    });
    details.open = false;
    get("[name=gw-route]:checked").focus({ preventScroll: true });
    render();
  });
  render();
})();
