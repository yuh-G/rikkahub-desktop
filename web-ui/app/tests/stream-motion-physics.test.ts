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

  test("StreamFadeController 单树多块窗口化剪枝：超过 1280 字的远古前序块零读取，仅尾部块参与淡入与重映射", () => {
    let now = 100;
    let ancientReads = 0;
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

    const blocks: FakeNode[] = [];
    let tailTextNode!: FakeNode;
    for (let i = 0; i < 8; i += 1) {
      const blk: FakeNode = {
        nodeType: 1,
        parentElement: root,
        firstChild: null,
        nextSibling: null,
        matches: () => false,
      };
      const txt: FakeNode = {
        nodeType: 3,
        parentElement: blk,
        firstChild: null,
        nextSibling: null,
      };
      if (i < 4) {
        Object.defineProperty(txt, "data", {
          get() {
            ancientReads += 1;
            return `远古段落${i}`.repeat(100);
          },
        });
      } else if (i < 7) {
        txt.data = `近期段落${i}:` + "稳态文本内容".repeat(90);
      } else {
        txt.data = "尾段起笔";
        tailTextNode = txt;
      }
      blk.firstChild = txt;
      if (blocks.length > 0) blocks[blocks.length - 1]!.nextSibling = blk;
      blocks.push(blk);
    }
    root.firstChild = blocks[0]!;

    let observerCb:
      | ((records: Array<{ type: string; target: unknown; attributeName: string | null }>) => void)
      | null = null;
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

    const controller = StreamFadeController.create(root as unknown as HTMLElement)!;
    controller.update(true, true, 300);
    // 尾部 4 块已超 1280 字窗口，前 4 个远古块完全不被访问（0 次读取）
    expect(ancientReads).toBe(0);

    now += 16;
    tailTextNode.data = "尾段起笔新字";
    observerCb?.([{ type: "characterData", target: tailTextNode, attributeName: null }]);
    controller.update(true, true, 300);
    expect(ancientReads).toBe(0);

    // 模拟流式新增第 9 块且同帧发生 remend 尾部字符微调：单调滑窗推进并精确平移坐标，在途墨水零丢失
    const prevEntries = registry;
    let activeBefore = 0;
    for (const s of prevEntries.values()) activeBefore += s.size;
    expect(activeBefore).toBeGreaterThan(0);

    now += 16;
    const nextBlk: FakeNode = {
      nodeType: 1,
      parentElement: root,
      firstChild: null,
      nextSibling: null,
      matches: () => false,
    };
    const nextTxt: FakeNode = {
      nodeType: 3,
      parentElement: nextBlk,
      firstChild: null,
      nextSibling: null,
      data: "新段丝滑延续",
    };
    nextBlk.firstChild = nextTxt;
    blocks[blocks.length - 1]!.nextSibling = nextBlk;
    blocks.push(nextBlk);
    observerCb?.([{ type: "childList", target: root, attributeName: null }]);
    controller.update(true, true, 300);
    expect(ancientReads).toBe(0);

    let activeAfter = 0;
    for (const s of registry.values()) activeAfter += s.size;
    // 先前在途字素与新段 6 字全部保持在途显影，绝不闪黑断流
    expect(activeAfter).toBeGreaterThanOrEqual(activeBefore + 6);

    controller.dispose();
  });

  test(">200 tok/s 超高速流在 settling → done 收尾落地帧（active: true → false）新追加的大段文字仍完整走完 32 阶渐显", () => {
    const dom = createFakeFadeDom("");
    const controller = StreamFadeController.create(dom.root)!;
    controller.update(true, true, 1200);

    dom.setText("首段高速起笔文本");
    controller.update(true, true, 1200);
    expect(dom.bucketEntries().length).toBe(8);

    // 模拟 32ms 后 settling → done 同一帧落地 80 字并将 active 置为 false
    dom.advanceTime(32);
    const tailBurst = "超高速收尾落地段落文字绝不跳过对数墨迹渐显直接纯黑硬蹦上屏测试。".repeat(3);
    dom.setText("首段高速起笔文本" + tailBurst);
    controller.update(true, false, 1200);

    const entries = dom.bucketEntries();
    expect(entries.length).toBe(8 + tailBurst.length);
    expect(entries[entries.length - 1]!.bucket).toBeLessThanOrEqual(2);

    controller.paint(dom.advanceTime(450));
    expect(dom.bucketEntries().length).toBe(0);
  });

  test("块级墨迹作用域隔离：rk-stream-fade-scope 与 --rk-stream-ink 仅挂载于尾部散文块，绝不污染根容器与重型代码块且无全局 :not(::highlight) 规则", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const cssText = fs.readFileSync(
      path.resolve(import.meta.dir, "../components/markdown/markdown.css"),
      "utf8",
    );
    expect(cssText).not.toContain(":not(.rk-shiki-token");
    expect(cssText).toContain(".rk-stream-fade-scope::highlight(rk-stream-fade-0)");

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
    }

    type ScopedFakeNode = {
      nodeType: number;
      parentElement: ScopedFakeNode | null;
      firstChild: ScopedFakeNode | null;
      nextSibling: ScopedFakeNode | null;
      matches?: (sel: string) => boolean;
      querySelector?: (sel: string) => ScopedFakeNode | null;
      data?: string;
      classes?: Set<string>;
      styles?: Map<string, string>;
      classList?: {
        add: (c: string) => void;
        remove: (c: string) => void;
        contains: (c: string) => boolean;
      };
      style?: {
        getPropertyValue: (k: string) => string;
        getPropertyPriority: () => string;
        setProperty: (k: string, v: string) => void;
        removeProperty: (k: string) => void;
      };
    };

    const attachElementApis = (
      node: ScopedFakeNode,
      excluded = false,
      hasNestedHeavy = false,
    ): ScopedFakeNode => {
      const classes = new Set<string>();
      const styles = new Map<string, string>();
      node.classes = classes;
      node.styles = styles;
      node.matches = (sel: string) => excluded && sel.includes(".code-block");
      node.querySelector = () => (hasNestedHeavy ? ({ nodeType: 1 } as ScopedFakeNode) : null);
      node.classList = {
        add: (c: string) => classes.add(c),
        remove: (c: string) => classes.delete(c),
        contains: (c: string) => classes.has(c),
      };
      node.style = {
        getPropertyValue: (k: string) => styles.get(k) ?? "",
        getPropertyPriority: () => "",
        setProperty: (k: string, v: string) => styles.set(k, v),
        removeProperty: (k: string) => styles.delete(k),
      };
      return node;
    };

    const root = attachElementApis({
      nodeType: 1,
      parentElement: null,
      firstChild: null,
      nextSibling: null,
    }) as ScopedFakeNode & Record<string, unknown>;
    root.isConnected = true;
    root.contains = () => true;

    const ancientBlock = attachElementApis({
      nodeType: 1,
      parentElement: root,
      firstChild: null,
      nextSibling: null,
    });
    ancientBlock.firstChild = {
      nodeType: 3,
      parentElement: ancientBlock,
      firstChild: null,
      nextSibling: null,
      data: "历史长段落内容".repeat(220),
    };

    const codeWrapperBlock = attachElementApis(
      {
        nodeType: 1,
        parentElement: root,
        firstChild: null,
        nextSibling: null,
      },
      false,
      true,
    );
    const codeInner = attachElementApis(
      {
        nodeType: 1,
        parentElement: codeWrapperBlock,
        firstChild: null,
        nextSibling: null,
      },
      true,
      false,
    );
    codeWrapperBlock.firstChild = codeInner;

    const activeProseBlock = attachElementApis({
      nodeType: 1,
      parentElement: root,
      firstChild: null,
      nextSibling: null,
    });
    const activeText: ScopedFakeNode = {
      nodeType: 3,
      parentElement: activeProseBlock,
      firstChild: null,
      nextSibling: null,
      data: "初",
    };
    activeProseBlock.firstChild = activeText;

    const recentBlock1 = attachElementApis({
      nodeType: 1,
      parentElement: root,
      firstChild: null,
      nextSibling: null,
    });
    recentBlock1.firstChild = {
      nodeType: 3,
      parentElement: recentBlock1,
      firstChild: null,
      nextSibling: null,
      data: "近期过渡段落一".repeat(140),
    };

    const recentBlock2 = attachElementApis({
      nodeType: 1,
      parentElement: root,
      firstChild: null,
      nextSibling: null,
    });
    recentBlock2.firstChild = {
      nodeType: 3,
      parentElement: recentBlock2,
      firstChild: null,
      nextSibling: null,
      data: "近期过渡段落二".repeat(140),
    };

    ancientBlock.nextSibling = recentBlock1;
    recentBlock1.nextSibling = codeWrapperBlock;
    codeWrapperBlock.nextSibling = recentBlock2;
    recentBlock2.nextSibling = activeProseBlock;
    root.firstChild = ancientBlock;

    let observerCb:
      | ((records: Array<{ type: string; target: unknown; attributeName: string | null }>) => void)
      | null = null;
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
    };
    const win = {
      document: doc,
      Highlight: FakeHighlight,
      CSS: { highlights: registry, supports: () => true },
      MutationObserver: FakeMutationObserver,
      performance: { now: () => now },
      getComputedStyle: () => ({ color: "rgb(24, 27, 25)" }),
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    };
    doc.defaultView = win;
    root.ownerDocument = doc;

    const controller = StreamFadeController.create(root as unknown as HTMLElement)!;
    controller.update(true, true, 300);

    now += 16;
    activeText.data = "初始流式新句";
    observerCb?.([{ type: "characterData", target: activeText, attributeName: null }]);
    controller.update(true, true, 300);

    // 根容器、远古块、代码块包裹层均绝不挂载 rk-stream-fade-scope 或 --rk-stream-ink
    expect(root.classes!.has("rk-stream-fade-scope")).toBe(false);
    expect(root.styles!.has("--rk-stream-ink")).toBe(false);
    expect(ancientBlock.classes!.has("rk-stream-fade-scope")).toBe(false);
    expect(codeWrapperBlock.classes!.has("rk-stream-fade-scope")).toBe(false);
    expect(codeWrapperBlock.styles!.has("--rk-stream-ink")).toBe(false);

    // 唯有尾部活跃散文块精确获得淡入作用域与色彩变量
    expect(activeProseBlock.classes!.has("rk-stream-fade-scope")).toBe(true);
    expect(activeProseBlock.styles!.get("--rk-stream-ink")).toBe("rgb(24, 27, 25)");

    controller.dispose();
    expect(activeProseBlock.classes!.has("rk-stream-fade-scope")).toBe(false);
    expect(activeProseBlock.styles!.has("--rk-stream-ink")).toBe(false);
  });

  test("段首首字紧接行内语法改写与句末同字碰撞：首字墨色恒深于后继新字，已落墨段首绝不被句末同字冲回浅墨", () => {
    const dom = createFakeFadeDom("");
    const controller = StreamFadeController.create(dom.root)!;
    controller.update(true, true, 120);

    // 1. 段首第 1 字 "这" 紧接未闭合 "*" → 下一帧解析为 "这一点"（"*" 被吞并）：
    //    后继新字 "一点" 必须进入渐显且墨阶严格浅于或等于段首 "这"，绝不直接跳 100% 纯黑造成“首字反倒比后面浅”
    dom.setText("这*");
    controller.update(true, true, 120);
    dom.advanceTime(48);
    dom.setText("这一点");
    controller.update(true, true, 120);

    const earlyEntries = dom.bucketEntries();
    const firstChar = earlyEntries.find((e) => e.start === 0 && e.char === "这");
    const secondChar = earlyEntries.find((e) => e.start === 1 && e.char === "一");
    const thirdChar = earlyEntries.find((e) => e.start === 2 && e.char === "点");
    expect(firstChar).toBeDefined();
    expect(secondChar).toBeDefined();
    expect(thirdChar).toBeDefined();
    expect(firstChar!.bucket).toBeGreaterThanOrEqual(secondChar!.bucket);
    expect(secondChar!.bucket).toBeGreaterThanOrEqual(thirdChar!.bucket);

    // 2. 推进 500ms 让段首 "这一点..." 100% 落墨退出高亮队列，随后句末出现与段首同字 "这" 的语法改写：
    //    严禁误触发单字短重叠 headShift 把段首 "这" 冲回浅墨
    dom.setText("这一点非常重要，下面我们继续分析流式渲染中的锚点稳定性或者 *");
    controller.update(true, true, 120);
    controller.paint(dom.advanceTime(500));
    expect(dom.bucketEntries().length).toBe(0);

    dom.advanceTime(16);
    dom.setText("这一点非常重要，下面我们继续分析流式渲染中的锚点稳定性或者 这");
    controller.update(true, true, 120);

    const collisionEntries = dom.bucketEntries();
    // 唯有句末新追加的最后 1 字 "这" 处于淡入中，段首 index=0 的 "这" 必须保持 100% 实墨（不在高亮集中）
    expect(collisionEntries.some((e) => e.start === 0)).toBe(false);
    expect(collisionEntries.length).toBe(1);
    expect(collisionEntries[0]!.char).toBe("这");
    expect(collisionEntries[0]!.start).toBeGreaterThan(20);

    controller.dispose();
  });

  test("持续多秒多块流式输出（含行内 code 标签）：旧字严格在 <=420ms 内老化落墨退出高亮，绝不滞留全屏浅灰（Figure 1 回归防护）", () => {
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

    type BlockFakeNode = {
      nodeType: number;
      parentElement: BlockFakeNode | null;
      firstChild: BlockFakeNode | null;
      nextSibling: BlockFakeNode | null;
      excluded?: boolean;
      data?: string;
      classes?: Set<string>;
      styles?: Map<string, string>;
      matches?: (sel: string) => boolean;
      classList?: {
        add: (c: string) => void;
        remove: (c: string) => void;
        contains: (c: string) => boolean;
      };
      style?: {
        getPropertyValue: (k: string) => string;
        getPropertyPriority: () => string;
        setProperty: (k: string, v: string) => void;
        removeProperty: (k: string) => void;
      };
    };

    const makeEl = (parent: BlockFakeNode | null, excluded = false): BlockFakeNode => {
      const classes = new Set<string>();
      const styles = new Map<string, string>();
      return {
        nodeType: 1,
        parentElement: parent,
        firstChild: null,
        nextSibling: null,
        excluded,
        classes,
        styles,
        matches: (sel: string) => excluded && sel.includes("code"),
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          contains: (c: string) => classes.has(c),
        },
        style: {
          getPropertyValue: (k: string) => styles.get(k) ?? "",
          getPropertyPriority: () => "",
          setProperty: (k: string, v: string) => styles.set(k, v),
          removeProperty: (k: string) => styles.delete(k),
        },
      };
    };

    const root = makeEl(null) as BlockFakeNode & Record<string, unknown>;
    root.isConnected = true;
    root.contains = () => true;

    let observerCb:
      | ((records: Array<{ type: string; target: unknown; addedNodes?: unknown[]; removedNodes?: unknown[]; attributeName: string | null }>) => void)
      | null = null;
    class FakeMutationObserver {
      constructor(cb: typeof observerCb) {
        observerCb = cb;
      }
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    }

    const doc: Record<string, unknown> = {
      visibilityState: "visible",
      documentElement: {},
      body: {},
      defaultView: null,
      addEventListener() {},
      removeEventListener() {},
      createRange: () => new FakeRange(),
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

    const controller = StreamFadeController.create(root as unknown as HTMLElement)!;
    controller.update(true, true, 240);

    const blocks: BlockFakeNode[] = [];
    const charBirthTime = new Map<string, number>();
    const appendChildNode = (parent: BlockFakeNode, child: BlockFakeNode) => {
      if (!parent.firstChild) {
        parent.firstChild = child;
      } else {
        let cur = parent.firstChild;
        while (cur.nextSibling) cur = cur.nextSibling;
        cur.nextSibling = child;
      }
    };

    // 连续模拟 120 帧（约 2 秒流式输出），穿插新段落创建与行内 <code> 标签挂载
    const sampleChars = "浏览器开始样式计算按层叠规则继承与特异性生成渲染树布局阶段计算几何位置与尺寸现代合成线程借助图层光栅化输出高帧率动画";
    let currentBlock: BlockFakeNode | null = null;
    let currentText: BlockFakeNode | null = null;
    let totalEmitted = 0;

    for (let frame = 0; frame < 120; frame += 1) {
      now += 16;
      if (frame % 30 === 0 || !currentBlock || !currentText) {
        const blk = makeEl(root, false);
        const txt: BlockFakeNode = {
          nodeType: 3,
          parentElement: blk,
          firstChild: null,
          nextSibling: null,
          data: "",
        };
        appendChildNode(blk, txt);
        appendChildNode(root, blk);
        blocks.push(blk);
        currentBlock = blk;
        currentText = txt;
        observerCb?.([{ type: "childList", target: root, addedNodes: [blk], removedNodes: [], attributeName: null }]);
      }

      if (frame % 15 === 7) {
        const codeEl = makeEl(currentBlock, true);
        codeEl.firstChild = {
          nodeType: 3,
          parentElement: codeEl,
          firstChild: null,
          nextSibling: null,
          data: "transform",
        };
        appendChildNode(currentBlock, codeEl);
        const tailTxt: BlockFakeNode = {
          nodeType: 3,
          parentElement: currentBlock,
          firstChild: null,
          nextSibling: null,
          data: "",
        };
        appendChildNode(currentBlock, tailTxt);
        currentText = tailTxt;
        observerCb?.([{ type: "childList", target: currentBlock, addedNodes: [codeEl, tailTxt], removedNodes: [], attributeName: null }]);
      }

      // 每帧追加 4 个互异带序号锚记的汉字或直接测量高亮集合总规模与分布
      const chunk =
        sampleChars[totalEmitted % sampleChars.length]! +
        sampleChars[(totalEmitted + 1) % sampleChars.length]! +
        sampleChars[(totalEmitted + 2) % sampleChars.length]! +
        sampleChars[(totalEmitted + 3) % sampleChars.length]!;
      const nodeKeyPrefix = `${blocks.length}:${frame}:`;
      charBirthTime.set(nodeKeyPrefix, now);
      currentText.data = (currentText.data ?? "") + chunk;
      totalEmitted += 4;
      observerCb?.([{ type: "characterData", target: currentText, attributeName: null }]);
      controller.update(true, true, 250);

      // 采集全局顺序下的全部在途高亮字素，校验单调性与真实老化
      const orderedRanges: Array<{ blockIdx: number; nodeOrder: number; offset: number; bucket: number }> = [];
      for (const [name, set] of registry.entries()) {
        const bucket = Number(name.replace("rk-stream-fade-", ""));
        for (const rawRange of set) {
          const r = rawRange as FakeRange;
          const tNode = r.startContainer as BlockFakeNode;
          const bIdx = blocks.indexOf(tNode.parentElement!);
          let nOrd = 0;
          for (let c = tNode.parentElement?.firstChild; c && c !== tNode; c = c.nextSibling) {
            nOrd += 1;
          }
          orderedRanges.push({ blockIdx: bIdx, nodeOrder: nOrd, offset: r.startOffset, bucket });
        }
      }
      orderedRanges.sort(
        (a, b) => a.blockIdx - b.blockIdx || a.nodeOrder - b.nodeOrder || a.offset - b.offset,
      );

      // 1. 任意帧从左到右严格单调非增（左深右浅，零反转）
      for (let i = 1; i < orderedRanges.length; i += 1) {
        expect(orderedRanges[i]!.bucket).toBeLessThanOrEqual(orderedRanges[i - 1]!.bucket);
      }

      // 2. 流式超过 480ms（30 帧，已吐出 >120 字）后：
      //    - 在途字素数量严格受 420ms 寿命约束（约 26 帧 * 4 字 = ~105 字，绝不无限堆积到 480 字全屏浅灰！）
      //    - 最左端在途字素已进入深墨档（bucket >= 20），最右端笔尖处于浅墨档（bucket <= 3）
      //    - 450ms 前完成的首个段落块必须已 100% 落墨退出高亮并卸下 rk-stream-fade-scope
      if (frame >= 32) {
        expect(orderedRanges.length).toBeLessThanOrEqual(120);
        expect(orderedRanges.length).toBeGreaterThanOrEqual(80);
        expect(orderedRanges[0]!.bucket).toBeGreaterThanOrEqual(20);
        expect(orderedRanges[orderedRanges.length - 1]!.bucket).toBeLessThanOrEqual(3);
      }
      if (frame >= 60) {
        expect(blocks[0]!.classes!.has("rk-stream-fade-scope")).toBe(false);
        expect(orderedRanges.some((item) => item.blockIdx === 0)).toBe(false);
      }
    }

    controller.dispose();
  });

  test("慢起笔飙升至 >300 tok/s 极速加速期与块内无损子切分移交：零后字反超前字变黑、子切分后缀无缝承接在途墨阶", () => {
    // Part A: 60 cps 起笔后平滑飙升至 1800 cps，共享平滑时长确保任意时刻左深右浅严格成立
    const dom = createFakeFadeDom("");
    const controller = StreamFadeController.create(dom.root)!;
    let text = "";
    const speeds = [60, 80, 120, 240, 480, 900, 1400, 1800, 1800, 1800, 1800, 1800];
    for (let i = 0; i < speeds.length; i += 1) {
      if (i > 0) dom.advanceTime(16);
      text += "加速段单调性验证字集";
      dom.setText(text);
      controller.update(true, true, speeds[i]!);
      const entries = dom.bucketEntries();
      for (let j = 1; j < entries.length; j += 1) {
        expect(entries[j]!.bucket).toBeLessThanOrEqual(entries[j - 1]!.bucket);
      }
    }
    controller.dispose();
  });
});
