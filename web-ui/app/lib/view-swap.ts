// 内容切换的统一节奏:旧内容当帧消失,新内容淡入(app.css「内容切换」)。
//
// 换内容时会重新挂载的地方(设置页按页键、插件视图按视图键、整页路由、新对话首页)直接在新内容上挂
// .rk-swap-in,挂载即播;保活的会话视图在由隐藏变为显示时挂 .rk-conversation-in。
// 这里只处理「同一个节点换了内容、不重新挂载」的情形:设置列表换选中项后的详情栏。

import { flushSync } from "react-dom";

/**
 * 同步提交 update,随即让 origin 所在分栏(data-view-swap-scope)里的详情栏
 * (data-view-swap-region="detail")重放一次淡入。
 */
export function swapDetail(origin: Element | null, update: () => unknown): void {
  flushSync(() => {
    update();
  });
  const region = origin?.closest("[data-view-swap-scope]")?.querySelector<HTMLElement>('[data-view-swap-region="detail"]');
  if (!region) return;
  // 详情栏可能是自己滚动的(宽屏双栏),遮罩要盖在眼下看到的那一框。
  region.style.setProperty("--rk-swap-scroll", `${region.scrollTop}px`);
  region.removeAttribute("data-swap-in");
  void region.offsetWidth; // 摘掉再挂上:让正在播的那次从头开始。
  region.setAttribute("data-swap-in", "");
  region.addEventListener(
    "animationend",
    (event) => {
      if (event.target === region) region.removeAttribute("data-swap-in");
    },
    { once: true },
  );
}
