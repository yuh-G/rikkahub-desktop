import { describe, expect, test } from "bun:test";
import {
  computeFadeDurationMs,
  computeFadeTailSize,
  FADE_COMPACT_MAX_SPAN_CHARS,
  FADE_DURATION_MS,
  FADE_MAX_SPAN_CHARS,
  FADE_MAX_TAIL_SIZE,
  FADE_MIN_DURATION_MS,
  FADE_MIN_NARROW_SPAN_CHARS,
  FADE_STEPS,
  resolveFadeMaxSpanChars,
  reverseLogFadeProgress,
  StreamFadeController,
} from "../lib/stream-logarithmic-fade";
import { extractThinkingTitle } from "../lib/utils";

function createFakeFadeDom(initialText = "") {
  let now = 100;
  const registry = new Map<string, Set<unknown>>();
  class FakeHighlight extends Set<unknown> {}
  class FakeRange {
    startContainer: unknown = null;
    startOffset = 0;
    endContainer: unknown = null;
    endOffset = 0;
    setStart(node: unknown, offset: number) {
      this.startContainer = node;
      this.startOffset = offset;
    }
    setEnd(node: unknown, offset: number) {
      this.endContainer = node;
      this.endOffset = offset;
    }
    toString() {
      const node = this.startContainer as { data?: string } | null;
      return node?.data?.slice(this.startOffset, this.endOffset) ?? "";
    }
  }

  const textNode = {
    nodeType: 3,
    data: initialText,
    parentElement: null as unknown,
  };
  const classSet = new Set<string>();
  const styleMap = new Map<string, string>();
  const root: Record<string, unknown> = {
    isConnected: true,
    parentElement: null,
    ownerDocument: null,
    matches: () => false,
    contains: (target: unknown) => target === root || target === textNode,
    classList: {
      add: (cls: string) => classSet.add(cls),
      remove: (cls: string) => classSet.delete(cls),
      contains: (cls: string) => classSet.has(cls),
    },
    style: {
      getPropertyValue: (k: string) => styleMap.get(k) ?? "",
      getPropertyPriority: () => "",
      setProperty: (k: string, v: string) => styleMap.set(k, v),
      removeProperty: (k: string) => styleMap.delete(k),
    },
  };
  textNode.parentElement = root;

  let observerCb: ((records: Array<{ type: string; target: unknown; attributeName: null }>) => void) | null =
    null;
  class FakeMutationObserver {
    constructor(cb: typeof observerCb) {
      observerCb = cb;
    }
    observe() {}
    disconnect() {}
  }

  const doc: Record<string, unknown> = {
    visibilityState: "visible",
    documentElement: {},
    body: {},
    defaultView: null,
    addEventListener() {},
    removeEventListener() {},
    createRange: () => new FakeRange(),
    createTreeWalker: () => {
      let yielded = false;
      return {
        nextNode: () => {
          if (yielded) return null;
          yielded = true;
          return textNode;
        },
      };
    },
  };
  const win = {
    document: doc,
    Highlight: FakeHighlight,
    CSS: { highlights: registry, supports: () => true },
    MutationObserver: FakeMutationObserver,
    performance: { now: () => now },
    getComputedStyle: () => ({ color: "rgb(20, 20, 19)" }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  };
  doc.defaultView = win;
  root.ownerDocument = doc;

  return {
    root: root as unknown as HTMLElement,
    registry,
    advanceTime(dtMs: number) {
      now += dtMs;
      return now;
    },
    setText(next: string) {
      textNode.data = next;
      observerCb?.([{ type: "characterData", target: textNode, attributeName: null }]);
    },
    bucketEntries() {
      const items: Array<{ start: number; bucket: number; char: string }> = [];
      for (const [name, set] of registry.entries()) {
        const bucket = Number(name.replace("rk-stream-fade-", ""));
        for (const r of set) {
          const range = r as FakeRange;
          items.push({ start: range.startOffset, bucket, char: range.toString() });
        }
      }
      return items.sort((a, b) => a.start - b.start);
    },
  };
}

describe("stream-motion-physics (32 档反向对数跨行舒缓墨水显影)", () => {
  test("reverseLogFadeProgress 为严格递增的反向对数凸曲线（前半程通透留白、后半程沉稳落墨）", () => {
    expect(reverseLogFadeProgress(-1)).toBe(0);
    expect(reverseLogFadeProgress(0)).toBe(0);
    expect(reverseLogFadeProgress(1)).toBe(1);
    expect(reverseLogFadeProgress(2)).toBe(1);
    expect(reverseLogFadeProgress(Number.NaN)).toBe(1);
    expect(FADE_STEPS).toBe(32);

    let prev = -1;
    for (let i = 0; i <= 20; i += 1) {
      const v = reverseLogFadeProgress(i / 20);
      expect(v).toBeGreaterThan(prev);
      prev = v;
    }

    // 反向对数凸型显影：前 25% 时间仍 <16%，前 50% 时间仍 <35%（保持柔和浅灰阴影），
    // 后半程增幅大于前半程增幅的 2 倍，形成跨 2~3 行的舒缓阅读拖尾。
    const q1 = reverseLogFadeProgress(0.25);
    const mid = reverseLogFadeProgress(0.5);
    const q3 = reverseLogFadeProgress(0.75);
    expect(q1).toBeLessThan(0.16);
    expect(mid).toBeLessThan(0.35);
    expect(q3).toBeLessThan(0.58);
    expect(1 - mid).toBeGreaterThan(mid * 2);
  });

  test("computeFadeDurationMs 与 computeFadeTailSize：中高速保持 420ms 跨行窗口，超极速流平滑收束不断尾", () => {
    // 常规与快速流（<=900 chars/s，约 <=225 tokens/s 英文 / <=500 tokens/s 中文）保持完整 420ms
    expect(computeFadeDurationMs(60)).toBe(FADE_DURATION_MS);
    expect(computeFadeDurationMs(300)).toBe(FADE_DURATION_MS);
    expect(computeFadeDurationMs(850)).toBe(FADE_DURATION_MS);

    // 300 chars/s（约 160~180 tokens/s）时在途窗口达 126 字素（约 2.5 行，满足跨三行舒缓阴影）
    expect(computeFadeTailSize(35)).toBe(32);
    expect(computeFadeTailSize(300)).toBe(126);
    expect(computeFadeTailSize(800)).toBe(336);

    // >200~600 tokens/s 英文超极速（1600~2400 chars/s）：时长平滑收束至 [180ms, 420ms)，窗口不爆表
    const ultraDur = computeFadeDurationMs(1600);
    expect(ultraDur).toBeGreaterThanOrEqual(FADE_MIN_DURATION_MS);
    expect(ultraDur).toBeLessThan(FADE_DURATION_MS);
    expect(computeFadeTailSize(1600)).toBeLessThanOrEqual(FADE_MAX_TAIL_SIZE);
    expect(computeFadeTailSize(10000)).toBe(FADE_MAX_TAIL_SIZE);
    expect(computeFadeTailSize(Number.NaN)).toBe(32);
  });

  test("StreamFadeController 高速多帧连续吐字（>200 tokens/s）：保留 >220 个在途字素不断尾，且从左到右墨色单调无斑马纹", () => {
    const dom = createFakeFadeDom("");
    const controller = StreamFadeController.create(dom.root)!;
    expect(controller).not.toBeNull();
    controller.update(true, true, 800);

    // 模拟 800 chars/s（~200+ tokens/s）在 60Hz 下连续推进 20 帧（每帧 13 字，共 260 字，历时 320ms < 420ms）
    let text = "";
    for (let frame = 0; frame < 20; frame += 1) {
      if (frame > 0) dom.advanceTime(16);
      text += "天地玄黄宇宙洪荒日月盈昃辰";
      dom.setText(text);
      controller.update(true, true, 800);
    }

    const entries = dom.bucketEntries();
    // 260 字均在 420ms 寿命内，绝不被旧版 160 上限腰斩断尾
    expect(entries.length).toBe(260);

    // 从左到右（旧字 → 笔尖新字）bucket 严格单调非增，绝无跨帧深浅交替的斑马纹
    for (let i = 1; i < entries.length; i += 1) {
      expect(entries[i]!.bucket).toBeLessThanOrEqual(entries[i - 1]!.bucket);
    }
    // 首段仍在柔和过渡中，最末笔尖处于最浅墨阶（<=2）
    expect(entries[entries.length - 1]!.bucket).toBeLessThanOrEqual(2);
    expect(entries[0]!.bucket).toBeGreaterThan(entries[entries.length - 1]!.bucket);

    // 即使流结束后速率归零，已在途的 260 字也完整走完余下显影而不瞬间跳黑
    controller.update(true, false, 0);
    expect(dom.bucketEntries().length).toBe(260);
    controller.paint(dom.advanceTime(450));
    expect(dom.bucketEntries().length).toBe(0);
  });

  test("StreamFadeController 在 frozenPrefix 头部截断且含重复语法锚点时精准重映射在途淡入区间", () => {
    const dom = createFakeFadeDom("");
    const controller = StreamFadeController.create(dom.root)!;
    controller.update(true, true, 300);
    const prefixChunk = "前文段落内容。".repeat(12) + "\n\n";
    const repeatedPattern = "| 列甲 | 列乙 |\n| --- | --- |\n| 数据一 | 数据二 |\n| 数据三 | 数据四 |";
    dom.setText(prefixChunk + repeatedPattern);
    controller.update(true, true, 300);

    dom.advanceTime(80);
    // 同一帧内头部晋升截去 prefixChunk，同时尾部又追加新行（且包含重复表格分隔符模式）
    const nextTail = repeatedPattern + "\n| 数据五 | 数据六 |";
    dom.setText(nextTail);
    controller.update(true, true, 300);

    const entries = dom.bucketEntries();
    // 原 repeatedPattern 中的非空白字素与新追加字素均继续平滑淡入，且旧字墨色深于新追加字素
    const oldSample = entries.find((e) => e.char === "甲");
    const newSample = entries.find((e) => e.char === "六");
    expect(oldSample).toBeDefined();
    expect(newSample).toBeDefined();
    expect(oldSample!.bucket).toBeGreaterThan(newSample!.bucket);
    controller.dispose();
  });

  test("StreamFadeController 右向最大重叠锚点匹配：>=48 字重复长行头部截断时绝不误将已落墨旧行重新淡入，且 onIdleDispose 仅触发一次", () => {
    const dom = createFakeFadeDom("");
    let idleCount = 0;
    const controller = StreamFadeController.create(dom.root, () => {
      idleCount += 1;
    })!;
    controller.update(true, true, 300);

    const header = "短首段内容。\n\n";
    const repeatedLongRow =
      "| 这一行文本总长度严格超过四十八个字符用于验证重复长行头部截断时的锚点最长后缀匹配行为一致性校验 |\n";
    expect(repeatedLongRow.length).toBeGreaterThanOrEqual(48);

    dom.setText(header + repeatedLongRow.repeat(4));
    controller.update(true, true, 300);
    // 推进 500ms 让前 4 行重复长行全部完成 420ms 落墨（100% 实墨退出高亮，且自动卸下 fade scope 类免除代码块流式期伪元素样式开销）
    controller.paint(dom.advanceTime(500));
    expect(dom.bucketEntries().length).toBe(0);
    expect(dom.root.classList.contains("rk-stream-fade-scope")).toBe(false);

    // 触发头部晋升截去 header，同时末尾仅追加 1 个新字 "末"
    dom.setText(repeatedLongRow.repeat(4) + "末");
    controller.update(true, true, 300);
    expect(dom.root.classList.contains("rk-stream-fade-scope")).toBe(true);

    // 右向最大重叠匹配必须识别出前 4 行全部为已落墨旧文，仅有最后 1 个新字 "末" 进入淡入
    const entries = dom.bucketEntries();
    expect(entries.length).toBe(1);
    expect(entries[0]!.char).toBe("末");

    // 结束流并等待最后 1 字落墨，onIdleDispose 仅触发 1 次（不双调）
    controller.update(true, false, 0);
    controller.paint(dom.advanceTime(500));
    expect(idleCount).toBe(1);
  });

  test("工作区窄分栏与紧凑思维链预览自适应收束显影字素跨度，且逆向扫描 extractThinkingTitle O(1) 零拆行语义一致", () => {
    // 宽列（>=720px 或未测得）保持 380 字素，窄工作区分栏（360px）等比收束至 190 字素，极窄列保底 110 字素
    expect(resolveFadeMaxSpanChars(undefined, false)).toBe(FADE_MAX_SPAN_CHARS);
    expect(resolveFadeMaxSpanChars(760, false)).toBe(FADE_MAX_SPAN_CHARS);
    expect(resolveFadeMaxSpanChars(360, false)).toBe(190);
    expect(resolveFadeMaxSpanChars(120, false)).toBe(FADE_MIN_NARROW_SPAN_CHARS);

    // 紧凑思维链预览小窗（compact=true）收束至 <=150 字素，窄分栏下进一步等比收束
    expect(resolveFadeMaxSpanChars(undefined, true)).toBe(FADE_COMPACT_MAX_SPAN_CHARS);
    expect(resolveFadeMaxSpanChars(360, true)).toBe(75);
    expect(computeFadeDurationMs(800, 190)).toBe(238);

    // O(1) 逆向扫描最后一条独立加粗标题：支持 CRLF、末尾正文段落与超长 50KB 推理文本
    const longPrefix = "推理细节行内容。\n".repeat(4000);
    expect(extractThinkingTitle(`${longPrefix}**第一阶段**\r\n中间说明\r\n**终局架构校核**\r\n收尾散文\r\n\r\n`)).toBe(
      "终局架构校核",
    );
    expect(extractThinkingTitle("只有普通文本与行内 **非独占加粗** 内容")).toBeNull();
    expect(extractThinkingTitle("****\n**   **")).toBeNull();
  });

  test("StreamFadeController 零每帧强制重排（不读 clientWidth）且 O(1) 剪枝跳过代码块与表格子树变更", () => {
    let now = 100;
    let clientWidthReads = 0;
    let excludedDescendantReads = 0;
    const registry = new Map<string, Set<unknown>>();
    class FakeHighlight extends Set<unknown> {}
    class FakeRange {
      startContainer: unknown = null;
      startOffset = 0;
      endContainer: unknown = null;
      endOffset = 0;
      setStart(node: unknown, offset: number) {
        this.startContainer = node;
        this.startOffset = offset;
      }
      setEnd(node: unknown, offset: number) {
        this.endContainer = node;
        this.endOffset = offset;
      }
      toString() {
        const node = this.startContainer as { data?: string } | null;
        return node?.data?.slice(this.startOffset, this.endOffset) ?? "";
      }
    }

    type FakeNode = {
      nodeType: number;
      parentElement: FakeNode | null;
      firstChild: FakeNode | null;
      nextSibling: FakeNode | null;
      matches?: (sel: string) => boolean;
      data?: string;
    };

    const classSet = new Set<string>();
    const styleMap = new Map<string, string>();
    const root: FakeNode & Record<string, unknown> = {
      nodeType: 1,
      parentElement: null,
      firstChild: null,
      nextSibling: null,
      isConnected: true,
      ownerDocument: null,
      matches: () => false,
      contains: () => true,
      classList: {
        add: (cls: string) => classSet.add(cls),
        remove: (cls: string) => classSet.delete(cls),
        contains: (cls: string) => classSet.has(cls),
      },
      style: {
        getPropertyValue: (k: string) => styleMap.get(k) ?? "",
        getPropertyPriority: () => "",
        setProperty: (k: string, v: string) => styleMap.set(k, v),
        removeProperty: (k: string) => styleMap.delete(k),
      },
    };
    Object.defineProperty(root, "clientWidth", {
      get() {
        clientWidthReads += 1;
        return 720;
      },
    });

    const pBefore: FakeNode = {
      nodeType: 1,
      parentElement: root,
      firstChild: null,
      nextSibling: null,
      matches: () => false,
    };
    const textBefore: FakeNode = {
      nodeType: 3,
      parentElement: pBefore,
      firstChild: null,
      nextSibling: null,
      data: "前文",
    };
    pBefore.firstChild = textBefore;

    const codeCard: FakeNode = {
      nodeType: 1,
      parentElement: root,
      firstChild: null,
      nextSibling: null,
      matches: (sel) => sel.includes(".code-block"),
    };
    const shikiSpan: FakeNode = {
      nodeType: 1,
      parentElement: codeCard,
      firstChild: null,
      nextSibling: null,
      matches: () => false,
    };
    const shikiText: FakeNode = {
      nodeType: 3,
      parentElement: shikiSpan,
      firstChild: null,
      nextSibling: null,
    };
    Object.defineProperty(shikiText, "data", {
      get() {
        excludedDescendantReads += 1;
        return "const heavy = 1;";
      },
    });
    shikiSpan.firstChild = shikiText;
    codeCard.firstChild = shikiSpan;

    const pAfter: FakeNode = {
      nodeType: 1,
      parentElement: root,
      firstChild: null,
      nextSibling: null,
      matches: () => false,
    };
    const textAfter: FakeNode = {
      nodeType: 3,
      parentElement: pAfter,
      firstChild: null,
      nextSibling: null,
      data: "后",
    };
    pAfter.firstChild = textAfter;

    pBefore.nextSibling = codeCard;
    codeCard.nextSibling = pAfter;
    root.firstChild = pBefore;

    let observerCb:
      | ((records: Array<{ type: string; target: unknown; attributeName: string | null; oldValue?: string | null }>) => void)
      | null = null;
    class FakeMutationObserver {
      constructor(cb: typeof observerCb) {
        observerCb = cb;
      }
      observe() {}
      disconnect() {}
    }

    let resizeCb: ((entries: Array<{ contentRect: { width: number } }>) => void) | null = null;
    class FakeResizeObserver {
      constructor(cb: typeof resizeCb) {
        resizeCb = cb;
      }
      observe() {}
      disconnect() {}
    }

    const doc: Record<string, unknown> = {
      visibilityState: "visible",
      documentElement: {},
      body: {},
      defaultView: null,
      addEventListener() {},
      removeEventListener() {},
      createRange: () => new FakeRange(),
      createTreeWalker: () => {
        throw new Error("真实 DOM 快速路径不应退回全量 TreeWalker");
      },
    };
    const win = {
      document: doc,
      Highlight: FakeHighlight,
      CSS: { highlights: registry, supports: () => true },
      MutationObserver: FakeMutationObserver,
      ResizeObserver: FakeResizeObserver,
      performance: { now: () => now },
      getComputedStyle: () => ({ color: "rgb(20, 20, 19)" }),
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    };
    doc.defaultView = win;
    root.ownerDocument = doc;

    const controller = StreamFadeController.create(root as unknown as HTMLElement)!;
    expect(clientWidthReads).toBe(1); // 仅构造期读取 1 次初始列宽

    controller.update(true, true, 300);
    expect(clientWidthReads).toBe(1);
    expect(excludedDescendantReads).toBe(0); // 代码块子树被 O(1) 剪枝，完全不读内部 token 文本

    // 模拟流式代码块连续 50 帧 Shiki DOM 增删改与内部按钮属性变化：零重排、零子树扫描
    for (let i = 0; i < 50; i += 1) {
      now += 16;
      observerCb?.([
        { type: "childList", target: shikiSpan, attributeName: null },
        { type: "characterData", target: shikiText, attributeName: null },
      ]);
      controller.update(true, true, 300);
    }
    expect(clientWidthReads).toBe(1);
    expect(excludedDescendantReads).toBe(0);

    // 紧随代码块之后的散文段落追加新字，仍精准进入淡入且零 clientWidth 读取
    now += 16;
    textAfter.data = "后续正文";
    observerCb?.([{ type: "characterData", target: textAfter, attributeName: null }]);
    controller.update(true, true, 300);
    expect(clientWidthReads).toBe(1);
    expect(excludedDescendantReads).toBe(0);

    const chars: string[] = [];
    for (const set of registry.values()) {
      for (const r of set) chars.push((r as FakeRange).toString());
    }
    expect(chars.sort().join("")).toBe("文正续");

    // ResizeObserver 异步更新缓存列宽，无需读 clientWidth
    resizeCb?.([{ contentRect: { width: 360 } }]);
    expect(clientWidthReads).toBe(1);

    controller.dispose();
  });

  test("StreamFadeController 在重组件（\\uFFFC 哨兵）晋升且残留散文不足 48 字时精准保持在途淡入不断墨", () => {
    const dom = createFakeFadeDom("");
    const controller = StreamFadeController.create(dom.root)!;
    controller.update(true, true, 300);

    // 模拟前序 60 字散文 + 排除重组件哨兵 \uFFFC + 仅 4 字新散文
    const longHead = "前序长段落文本用于触发超四十八字符头部截断场景验证校验。".repeat(3);
    dom.setText(`${longHead}\uFFFC`);
    controller.update(true, true, 300);
    controller.paint(dom.advanceTime(500));
    expect(dom.bucketEntries().length).toBe(0);

    // 紧接重组件后吐出 4 字新散文
    dom.setText(`${longHead}\uFFFC简短总结`);
    controller.update(true, true, 300);
    expect(dom.bucketEntries().length).toBe(4);

    // 80ms 后 frozenPrefix 将 longHead + 重组件晋升出 liveTail，仅剩不足 48 字的 "简短总结" 并新追加 "更多"
    dom.advanceTime(80);
    dom.setText("简短总结更多");
    controller.update(true, true, 300);

    const entries = dom.bucketEntries();
    // 原 "简短总结" 4 字必须继续淡入（绝不瞬时跳黑），新 "更多" 2 字以更浅墨阶入场
    expect(entries.length).toBe(6);
    const oldChar = entries.find((e) => e.char === "简");
    const newChar = entries.find((e) => e.char === "多");
    expect(oldChar).toBeDefined();
    expect(newChar).toBeDefined();
    expect(oldChar!.bucket).toBeGreaterThan(newChar!.bucket);
    controller.dispose();
  });
});
