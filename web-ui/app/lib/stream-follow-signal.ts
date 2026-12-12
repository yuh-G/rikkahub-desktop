/**
 * StreamFollowSignal — 流式吐字引擎与滚动域提词器之间的零渲染共享信令总线。
 *
 * 文本流揭示层写入当前已揭示字符数（units）、实时速率（speedCps）、活跃态与推进时间戳；
 * 滚动跟随层按容器归属（scroller.contains(el)）选取最新活跃信源，并回写闭环背压倍率（revealScale）。
 */

export interface StreamFollowSignal {
  units: number;
  speedCps: number;
  active: boolean;
  revealScale: number;
  lastAdvanceAt: number;
}

interface FollowSourceEntry {
  readonly el: Element;
  readonly signal: StreamFollowSignal;
}

const activeSources = new Set<FollowSourceEntry>();

export function createStreamFollowSignal(): StreamFollowSignal {
  return {
    units: 0,
    speedCps: 60,
    active: false,
    revealScale: 1,
    lastAdvanceAt: 0,
  };
}

export function registerStreamFollowSource(
  el: Element,
  signal: StreamFollowSignal,
): () => void {
  const entry: FollowSourceEntry = { el, signal };
  activeSources.add(entry);
  return () => {
    activeSources.delete(entry);
  };
}

export function pickStreamFollowSource(scroller: Element): StreamFollowSignal | null {
  let picked: StreamFollowSignal | null = null;
  for (const entry of activeSources) {
    if (!entry.signal.active) continue;
    if (!scroller.contains(entry.el)) continue;
    if (picked === null || entry.signal.lastAdvanceAt >= picked.lastAdvanceAt) {
      picked = entry.signal;
    }
  }
  return picked;
}
