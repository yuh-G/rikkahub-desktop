// 内容切换的统一过渡(会话之间、设置的一级/二级、设置列表的详情、插件页视图栈、整页路由)。
//
// 做法:浏览器原生 View Transitions,但只给「旧画面」拍快照。切换前把将被替换的区域标上
// view-transition-name(区域在 DOM 上用 data-view-swap-region 声明,可空格分隔属于多种切换),
// 拍下旧画面后立刻撤掉名字,于是新内容不进快照、始终是活的 DOM;旧快照叠在上面,先停住,
// 等新内容真的画好(列表行排好、可见图片解码完、字体子集到齐)再淡出(app.css「视图切换」)。
//   - 没有空白帧:旧画面一直留到新内容就绪(会话快照、虚拟列表首屏、logo、字体);
//   - 新内容从不做透明度/位移动画:不被提成合成层,文字不在两种抗锯齿之间来回切,结束那一刻
//     不会出现「字左移一下」「图标缩一下」「某一行跳一下」;
//   - 新内容立刻可点(::view-transition 不接指针事件),连点时上一段过渡直接跳到终点。
// 不支持的浏览器、系统开了「减少动态效果」、页面不可见时直接切换。

import { flushSync } from "react-dom";

export type ViewSwapKind = "conversation" | "route" | "section" | "tab" | "detail";

/** 旧画面最多停多久等新内容就绪;到点就开始淡出(加载态由页面自己表达)。 */
const HOLD_MS = 300;
const SNAPSHOT_NAME = "rk-view-swap";
const OLD_PSEUDO = `::view-transition-old(${SNAPSHOT_NAME})`;

let swapSeq = 0;
/** 正在某次切换的 update 里:嵌套的切换并进外层(再起一次会打断外层,旧画面就丢了)。 */
let inUpdate = false;

type ViewTransitionLike = { ready: Promise<void>; finished: Promise<void> };
type StartViewTransition = (update: () => void) => ViewTransitionLike;

function startViewTransitionFn(): StartViewTransition | null {
  if (typeof document === "undefined") return null;
  const start = (document as Document & { startViewTransition?: StartViewTransition }).startViewTransition;
  if (typeof start !== "function") return null;
  if (document.visibilityState !== "visible") return null;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
  return start.bind(document);
}

function regionOf(kind: ViewSwapKind): HTMLElement | null {
  const declared = document.querySelector<HTMLElement>(`[data-view-swap-region~="${kind}"]`);
  if (!declared) return null;
  // 区域内可再指定真正换内容的那一块(会话窗格里只拍消息区:标签条、输入框是同一个组件,
  // 旧快照叠在活的输入框上会出现两个错位的输入框)。
  return declared.querySelector<HTMLElement>(`[data-view-swap-part~="${kind}"]`) ?? declared;
}

/**
 * 本次切换要拍的元素。快照叠在所有内容之上、不受祖先 overflow 裁剪,所以区域若是某个滚动
 * 容器里的一段(窄窗口下堆叠的详情栏、整页滚动的插件页),改拍那个滚动容器——拍到的就是
 * 用户眼下看到的那一框,不会溢出盖到页头上。
 */
function captureTarget(region: HTMLElement): HTMLElement {
  if (getComputedStyle(region).overflowY !== "visible") return region;
  let node = region.parentElement;
  while (node && node !== document.body) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === "auto" || overflow === "scroll") return node;
    node = node.parentElement;
  }
  return region;
}

/** 区域内落在视口里的图片都已加载完(失败也算完:logo 缺失时组件会换成首字母)。 */
function visibleImagesSettled(region: HTMLElement): boolean {
  for (const img of region.querySelectorAll("img")) {
    if (img.complete) continue;
    const rect = img.getBoundingClientRect();
    if (rect.width === 0 || rect.bottom < 0 || rect.top > window.innerHeight) continue;
    return false;
  }
  return true;
}

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/**
 * 在一次内容切换过渡里执行 update(同步提交)。settled 是调用方对「新内容画好了」的额外判断
 * (例如会话的消息列表首屏已排好),与图片、字体一起决定旧画面何时开始淡出。
 */
export function runViewSwap(kind: ViewSwapKind, update: () => unknown, settled?: () => boolean): void {
  const start = inUpdate ? null : startViewTransitionFn();
  const region = start ? regionOf(kind) : null;
  if (!start || !region) {
    update();
    return;
  }
  const target = captureTarget(region);
  const root = document.documentElement;
  const seq = ++swapSeq;
  const clickedAt = performance.now();
  root.dataset.viewSwap = kind;
  target.style.viewTransitionName = SNAPSHOT_NAME;
  const transition = start(() => {
    // 旧画面已拍下:撤掉区域名,新内容保持为活 DOM(见头注)。
    target.style.viewTransitionName = "";
    inUpdate = true;
    try {
      flushSync(() => {
        update();
      });
    } finally {
      inUpdate = false;
    }
  });
  transition.ready
    .then(async () => {
      const fade = document
        .getAnimations()
        .filter((animation) => (animation.effect as KeyframeEffect | null)?.pseudoElement === OLD_PSEUDO);
      fade.forEach((animation) => animation.pause());
      // 渲染已恢复:新内容在快照底下照常排版、加载图片和字体。连续两帧都就绪才放行,
      // 避免虚拟列表「先排一行、下一帧再补齐」这种中间态被露出来。
      let calm = 0;
      while (swapSeq === seq && performance.now() - clickedAt < HOLD_MS) {
        await nextFrame();
        const current = regionOf(kind);
        const ready =
          document.fonts.status !== "loading" &&
          (!current || visibleImagesSettled(current)) &&
          (settled ? settled() : true);
        calm = ready ? calm + 1 : 0;
        if (calm >= 2) break;
      }
      fade.forEach((animation) => animation.play());
    })
    // 被下一次切换打断时 ready 会以 AbortError 拒绝,这是预期内的跳过,不是错误。
    .catch(() => undefined);
  transition.finished
    .catch(() => undefined) // update 自身的异常在调用时已同步抛出,这里只负责收尾。
    .finally(() => {
      target.style.viewTransitionName = "";
      if (swapSeq !== seq) return;
      delete root.dataset.viewSwap;
    });
}

/**
 * 切到某个会话(null = 新对话首页)。旧画面停到聚焦窗格换上目标会话、拿到快照、
 * 消息列表首屏排好为止(窗格根节点的 data-conversation-id / data-conversation-ready,
 * 见 ConversationPaneView);本地已缓存的会话几帧内就绪。
 */
export function swapToConversation(targetId: string | null, apply: () => void): void {
  const key = targetId ?? "home";
  runViewSwap("conversation", apply, () => {
    const pane = document.querySelector<HTMLElement>(
      `[data-view-swap-region~="conversation"][data-conversation-id="${CSS.escape(key)}"][data-conversation-ready]`,
    );
    if (!pane) return false;
    if (targetId === null) return true;
    // 没有消息的会话没有列表,靠总时限放行。
    const list = pane.querySelector("[data-timeline-shown] [data-testid=virtuoso-item-list]");
    return Boolean(list && list.children.length > 0);
  });
}

/**
 * 站内整页跳转的 Link onClick:普通左键点击改走过渡,修饰键/中键等保持浏览器默认行为。
 * 页面根节点须声明 data-view-swap-region="route"。
 */
export function routeSwapClick(
  event: {
    button: number;
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
    defaultPrevented: boolean;
    preventDefault: () => void;
  },
  navigate: (to: string) => unknown,
  to: string,
): void {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return;
  }
  event.preventDefault();
  runViewSwap("route", () => navigate(to));
}
