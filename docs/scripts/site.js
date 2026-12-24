(() => {
  "use strict";

  const all = (selector) => [...document.querySelectorAll(selector)];
  const repo = "https://github.com/yuh-G/rikkahub-desktop";
  const readme = repo + "/blob/main/README";
  const titleZh = document.title;
  const description = document.querySelector('meta[name="description"]');
  const descriptionZh = description.content;
  const canonical = document.querySelector('link[rel="canonical"]');
  const languageKey = "rikkahub-lang";
  const labels = [];
  const attributes = { "data-en": "textContent", "data-label-en": "aria-label", "data-alt-en": "alt" };
  for (const [name, target] of Object.entries(attributes)) {
    for (const node of all("[" + name + "]")) {
      const original = target === "textContent" ? node.textContent : node.getAttribute(target);
      labels.push({ node, target, original, english: node.getAttribute(name) });
    }
  }

  let en;
  let version = "";
  function renderVersion() {
    if (version) for (const item of all("[data-version]")) item.textContent = "v" + version;
  }
  function setLocale(lang) {
    en = lang === "en";
    document.documentElement.lang = en ? "en" : "zh-CN";
    document.title = en ? "Rikkahub Desktop · AI chat, image creation and a Pi coding workspace" : titleZh;
    description.content = en
      ? "Connect cloud or local models, create images and code with Pi on Windows, Linux or Docker. Manage conversations locally and transfer backups to and from RikkaHub on Android."
      : descriptionZh;
    canonical.href = document.querySelector(en ? '[hreflang="en"]' : '[hreflang="zh-CN"]').href;
    for (const { node, target, original, english } of labels) {
      const value = en ? english : original;
      if (target === "textContent") node.textContent = value;
      else node.setAttribute(target, value);
    }
    for (const link of all("a[data-readme]")) {
      const anchor = link.dataset.readme === "docker" ? "docker" : en ? "-getting-started" : "-快速开始";
      link.href = readme + (en ? "" : "_ZH_CN") + ".md#" + anchor;
    }
    renderVersion();
    document.dispatchEvent(new CustomEvent("localechange", { detail: lang }));
  }

  const initial = new URLSearchParams(location.search).get("lang");
  let preferred;
  try {
    preferred = localStorage.getItem(languageKey);
  } catch {
    /* Storage is optional. */
  }
  const language = [initial, preferred].find((v) => v === "en" || v === "zh");
  setLocale(language ?? (navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en"));
  for (const toggle of all("[data-locale]")) {
    toggle.addEventListener("click", () => {
      const next = en ? "zh" : "en";
      setLocale(next);
      try {
        localStorage.setItem(languageKey, next);
      } catch {
        /* Private browsing */
      }
      if (location.protocol !== "file:") {
        const url = new URL(location.href);
        url.searchParams.set("lang", next);
        history.replaceState(null, "", url);
      }
    });
  }

  function showDocs() {
    const title = en ? "Documentation" : "使用文档";
    const dialog = document.createElement("dialog");
    dialog.className = "rh-dialog rh-docs";
    dialog.setAttribute("aria-label", title);
    dialog.innerHTML =
      '<button type="button"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="m5 5 14 14M19 5 5 19"/></svg></button>';
    const close = dialog.firstElementChild;
    close.setAttribute("aria-label", en ? "Close" : "关闭");
    close.onclick = () => dialog.close();
    dialog.addEventListener("close", () => dialog.remove());
    dialog.addEventListener("click", (event) => {
      if (event.target !== dialog) return;
      const bounds = dialog.getBoundingClientRect();
      if (
        event.clientX < bounds.left ||
        event.clientX > bounds.right ||
        event.clientY < bounds.top ||
        event.clientY > bounds.bottom
      )
        dialog.close();
    });
    document.body.append(dialog);
    dialog.insertAdjacentHTML(
      "beforeend",
      `
      <svg class="rh-book" aria-hidden="true" viewBox="0 0 24 24"><path d="M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14"/></svg>
      <h2>${title}</h2><p>${en ? "Coming soon" : "敬请期待"}</p>
      <a target="_blank" rel="noopener" href="${readme}${en ? ".md#-getting-started" : "_ZH_CN.md#-快速开始"}">${en ? "Quick start" : "先看快速开始"} ↗</a>`,
    );
    dialog.showModal();
  }

  for (const btn of all("[data-docs]")) btn.addEventListener("click", showDocs);
  if (location.hash === "#docs") showDocs();

  // R2 mirrors only the Windows installer. All other direct links require a matching GitHub asset.
  const mirror = "https://pub-d26eee7d911c4bab937ebe1729a4cefe.r2.dev";
  async function request(url, format) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(4500) });
      if (response.ok) return await response[format]();
    } catch {
      /* The static release page remains available. */
    }
    return null;
  }
  function parseTag(input) {
    const value = String(input || "")
      .trim()
      .replace(/^v/i, "");
    return /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(value) ? value : "";
  }
  function updateDownloads(tag, mirrorTag, published) {
    version = tag || mirrorTag;
    if (!version) return;
    renderVersion();
    const files = {
      primary: "x64-setup.exe",
      portable: "portable.zip",
      debian: "amd64.deb",
      linux: "linux_x64.tar.gz",
    };
    for (const [key, suffix] of Object.entries(files)) {
      const name = `Rikkahub_${version}_${suffix}`;
      const githubURL = repo + "/releases/download/v" + version + "/" + name;
      const href =
        key === "primary" && mirrorTag === version
          ? mirror + "/" + name
          : published.includes(githubURL)
            ? githubURL
            : repo + "/releases/latest";
      for (const link of all('[data-download="' + key + '"]')) link.href = href;
    }
  }
  async function getDownloads() {
    const cacheKey = "rikkahub-release";
    try {
      const info = JSON.parse(sessionStorage.getItem(cacheKey));
      if (info && Date.now() - info.timestamp < 300000 && Array.isArray(info.urls)) {
        updateDownloads(parseTag(info.tag), parseTag(info.mirrorTag), info.urls);
        return;
      }
    } catch {
      /* Session storage is optional. */
    }
    const github = request("https://api.github.com/repos/yuh-G/rikkahub-desktop/releases/latest", "json");
    const mirrorTag = parseTag(await request(mirror + "/latest.txt", "text"));
    updateDownloads("", mirrorTag, []);
    const release = await github;
    const tag = parseTag(release?.tag_name);
    const urls = Array.isArray(release?.assets) ? release.assets.map((asset) => asset?.browser_download_url) : [];
    updateDownloads(tag, mirrorTag, urls);
    if (tag && urls.length) {
      try {
        sessionStorage.setItem(cacheKey, JSON.stringify({ tag, mirrorTag, urls, timestamp: Date.now() }));
      } catch {
        /* No cache needed. */
      }
    }
  }
  getDownloads();
})();
