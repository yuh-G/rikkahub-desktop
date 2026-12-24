(() => {
  "use strict";
  const root = document.getElementById("flow-chat");
  if (!root) return;

  // Fixed reading example. The source notes are summaries, not live search results.
  const sources = [
    {
      mark: "nasa",
      initials: "N",
      publisher: "NASA",
      title: ["白天为什么能看见月亮？", "Why can you see the Moon during the day?"],
      summary: [
        "月亮靠反射阳光发亮。即使白天天空很亮，月亮反射的光仍可能足够明亮，让人看清它。",
        "Sunlight reflected by the Moon can make it bright enough to stand out against the daytime sky.",
      ],
      url: "https://www.nasa.gov/solar-system/why-can-you-see-the-moon-during-the-day-we-asked-a-nasa-scientist-episode-19/",
    },
    {
      mark: "csiro",
      initials: "C",
      publisher: "CSIRO",
      title: ["关于月亮的常见问题", "Common questions about the Moon"],
      summary: [
        "月亮离我们很近，在天空中占的面积也大。相比之下，多数恒星的光在白天会被明亮的天空淹没。",
        "The Moon is nearby and covers a large patch of sky. Distant stars appear much fainter and are harder to see in daylight.",
      ],
      url: "https://www.csiro.au/en/news/all/articles/2026/moon-facts",
    },
    {
      mark: "wsu",
      initials: "W",
      publisher: ["华盛顿州立大学", "WSU"],
      title: ["什么时候能在白天找到月亮？", "When to look for a daytime Moon"],
      summary: [
        "天气晴朗时，可以在上弦月前后的下午找月亮。等到下弦月前后，上午更容易看到它。",
        "On a clear day, look for a first quarter Moon in the afternoon or a last quarter Moon in the morning.",
      ],
      url: "https://askdruniverse.wsu.edu/2025/09/25/can-sometimes-see-moon-day/",
    },
    {
      mark: "science",
      initials: "S",
      publisher: "NASA Science",
      title: ["月相与月亮的升落时间", "Moon phases and rise times"],
      summary: [
        "在大多数纬度，上弦月大约在中午升起、午夜落下。确切时间随地点和季节而变。",
        "At most latitudes the first quarter Moon rises around noon and sets near midnight. Exact times depend on where you are and the time of year.",
      ],
      url: "https://science.nasa.gov/moon/moon-phases/",
    },
    {
      mark: "sky",
      initials: "S",
      publisher: "BBC Sky at Night",
      title: ["在日落之前观测月亮", "Spotting the Moon before sunset"],
      summary: [
        "满月前几天，月亮往往在日落前就已升起。观察月相有助于判断白天何时能看见它。",
        "In the days before a full Moon, the Moon can rise before sunset. Its phase helps you decide when to look.",
      ],
      url: "https://www.skyatnightmagazine.com/advice/why-can-see-moon-during-day",
    },
  ];
  const paths = {
    magnifier: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6",
    next: "m9 5 7 7-7 7",
    external: "M5 19 19 5M6 5h13v13",
    close: "M6 6 18 18M6 18 18 6",
    play: "M7 5v14l11-7Z",
    pause: "M8 5v14m8-14v14",
    replay: "M4 4v6h6m-6 0a8.4 8.4 0 1 1 1.7 7.1",
  };
  const icon = (key) => {
    const shape =
      key === "thought"
        ? '<ellipse cx="12" cy="12" rx="12" ry="4.6" transform="rotate(45 12 12)"/><ellipse cx="12" cy="12" rx="12" ry="4.6" transform="rotate(-45 12 12)"/><circle cx="12" cy="12" r=".9" fill="currentColor"/>'
        : `<path d="${paths[key]}"/>`;
    return `<svg viewBox="0 0 24 24" aria-hidden="true" class="fc-${key}">${shape}</svg>`;
  };
  const label = (zh, en) => `<span data-en="${en}">${zh}</span>`;
  const translated = (name) => (Array.isArray(name) ? label(...name) : name);
  const domain = (source) => new URL(source.url).hostname.replace(/^www\./, "");
  const badge = (source) => `<i class="fc-badge fc-${source.mark}" aria-hidden="true">${source.initials}</i>`;
  const ref = (number) =>
    `<button type="button" class="fc-ref" data-fc-source="${number - 1}" aria-label="查看来源 ${number}" data-label-en="View source ${number}">${number}</button>`;
  const entry = (source, i) => `
    <button type="button" class="fc-hit" data-fc-source="${i}" aria-haspopup="dialog">
      ${badge(source)}
      <span class="fc-hit-title">${translated(source.publisher)} · ${translated(source.title)}</span>
      <span class="fc-domain">${domain(source)}</span>${icon("next")}
    </button>`;
  const sourceNote = (source, i) => `
    <article class="fc-note" tabindex="-1">
      <div class="fc-site">${badge(source)}<strong>${translated(source.publisher)}</strong>
        <span class="fc-domain">${domain(source)}</span><span class="fc-index">${i + 1}</span>
      </div>
      <a href="${source.url}" target="_blank" rel="noopener noreferrer">${translated(source.title)}${icon("external")}</a>
      <p>${translated(source.summary)}</p>
    </article>`;
  root.innerHTML = `
    <div class="fc-screen">
      <div class="fc-chat">
        <div class="fc-prompt">${label("今天下午看到了月亮，白天怎么也能看见它？", "I saw the Moon this afternoon. Why is it visible in daylight?")}</div>
        <div class="fc-author">
          <img width="34" height="34" alt="" src="assets/gemini-color.svg">
          <strong>Gemini 3 Pro</strong>
          <button type="button" data-play>${icon("pause")}${icon("play")}${icon("replay")}</button>
        </div>
        <div class="fc-card">
          <details class="fc-step" open>
            <summary>${icon("thought")}${label("思考过程", "Reasoning")}${icon("next")}</summary>
            <p class="fc-thought-text">${label("先查月亮为什么发亮，再看它什么时候升起。", "Check what makes the Moon bright and when it rises.")}</p>
          </details>
          <details class="fc-step" open>
            <summary>${icon("magnifier")}${label("联网搜索", "Web search")}
              <span class="fc-keywords">${label("白天的月亮 · 月相与月出", "Daytime Moon · Phases and moonrise")}</span>${icon("next")}
            </summary>
            <div class="fc-results">
              <button class="fc-all" type="button" data-fc-source="all" aria-haspopup="dialog">
                <span class="fc-stack">${sources.map(badge).join("")}</span>
                ${label("检索到 5 条结果", "5 results")}
                <span class="fc-more">${label("查看全部", "View all")}${icon("next")}</span>
              </button>
              ${sources.slice(0, 3).map(entry).join("")}
            </div>
          </details>
        </div>
        <div class="fc-answer">
          <span class="ink-tail"></span><span class="fc-references">${ref(1)}${ref(4)}</span>
        </div>
      </div>
      <div class="fc-overlay" hidden>
        <div class="fc-sheet" role="dialog" aria-labelledby="fc-sheet-heading">
          <div class="fc-sheet-top">
            <strong id="fc-sheet-heading">${icon("magnifier")}${label("搜索来源", "Search sources")}<span class="fc-total">5</span></strong>
            <button type="button" aria-label="关闭来源" data-label-en="Close sources">${icon("close")}</button>
          </div>
          <div class="fc-notes" tabindex="0">${sources.map(sourceNote).join("")}</div>
        </div>
      </div>
    </div>`;

  const find = (selector) => root.querySelector(selector);
  const answer = () =>
    document.documentElement.lang === "en"
      ? "The Moon reflects enough sunlight to stand out against blue sky. A first quarter Moon usually rises around noon."
      : "月亮白天也常在地平线上方。它反射的阳光足够亮时，我们就能在蓝天里看见它。上弦月通常在中午前后升起，下午就很容易找到。";

  const chat = find(".fc-chat");
  if (window.RikkaPlayback) {
    window.RikkaPlayback.createPlayer(chat, { text: answer });
  } else {
    const render = () => {
      find(".ink-tail").textContent = answer();
    };
    find("[data-play]").hidden = true;
    document.addEventListener("localechange", render);
    render();
  }

  const overlay = find(".fc-overlay");
  const close = find(".fc-sheet-top button");
  const notes = find(".fc-notes");
  let trigger;
  function openSheet(button) {
    trigger = button;
    const selected = button.dataset.fcSource;
    const index = selected === "all" ? -1 : Number(selected);
    const target = notes.children[index];
    Array.from(notes.children).forEach((note) => note.classList.toggle("fc-selected", note === target));
    chat.inert = true;
    overlay.hidden = false;
    notes.scrollTop = target ? target.offsetTop - 9 : 0;
    (target || close).focus({ preventScroll: true });
  }
  function closeSheet(returnFocus = true) {
    overlay.hidden = true;
    chat.inert = false;
    if (returnFocus) trigger?.focus({ preventScroll: true });
  }
  new MutationObserver(() => {
    if (root.hidden && !overlay.hidden) closeSheet(false);
  }).observe(root, { attributes: true, attributeFilter: ["hidden"] });
  root.addEventListener("click", (event) => {
    const button = event.target.closest("[data-fc-source]");
    if (button) openSheet(button);
    if (event.target === overlay || close.contains(event.target)) closeSheet();
  });
  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      closeSheet();
    }
  });
})();
