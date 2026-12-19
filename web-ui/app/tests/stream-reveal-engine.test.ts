import { describe, expect, test } from "bun:test";
import {
  clampToGraphemeBoundary,
  LIVE_LAG_UNIT_HARD_CEILING,
  MAX_LIVE_SPEED_CPS,
  StreamRevealEngine,
} from "../lib/stream-reveal-engine";

describe("StreamRevealEngine", () => {
  test("历史消息挂载（streaming=false）0ms 直通完整文本且无 rAF 工作", () => {
    const engine = new StreamRevealEngine("这是一段历史消息内容。", false, 0);
    const snap = engine.getSnapshot();
    expect(snap.text).toBe("这是一段历史消息内容。");
    expect(snap.phase).toBe("done");
    expect(snap.isAnimating).toBe(false);
    expect(engine.hasWork()).toBe(false);
  });

  test("新流首批挂载（streaming=true）从 0 平滑铺出，而非首帧砸进整批文本", () => {
    const initial = "第一句话在 33ms 后端攒批里已经到了三十多个字符，应该丝滑逐帧展开。";
    const engine = new StreamRevealEngine(initial, true, 0);
    expect(engine.getSnapshot().text).toBe("");
    expect(engine.hasWork()).toBe(true);

    const frame1 = engine.step(16, 16);
    expect(frame1.text.length).toBeGreaterThan(0);
    expect(frame1.text.length).toBeLessThan(initial.length);
    expect(frame1.isAnimating).toBe(true);
  });

  test("双档滞回追赶：注入 1200 字平滑加速追平无瞬跳，注入 3000 字触发 2400 硬顶兜底", () => {
    // (a) 1200 字爆发：不瞬移硬跳，每帧步进不超过 MAX_LIVE_SPEED_CPS*0.032+1，1.5s 内回落至 <320
    const burst = "你好世界".repeat(300); // 1200 字
    const engine = new StreamRevealEngine("", true, 0);
    let source = burst;
    engine.sync(source, true, 33);

    let now = 33;
    let prevCursor = 0;
    const maxStepPerFrame = MAX_LIVE_SPEED_CPS * 0.032 + 1;
    for (let f = 0; f < 94; f += 1) {
      now += 16;
      // 每 160ms 续喂少量文本，确保停留在在线追赶档而非静默排空
      if (f > 0 && f % 10 === 0) {
        source += "一二三四";
        engine.sync(source, true, now);
      }
      const snap = engine.step(16, now);
      expect(snap.cursor - prevCursor).toBeLessThanOrEqual(maxStepPerFrame);
      prevCursor = snap.cursor;
    }
    expect(source.length - prevCursor).toBeLessThan(320);

    // (b) 3000 字极端后台唤醒：单帧触发 2400 硬顶保护
    const huge = "你好世界".repeat(750); // 3000 字
    const hardEngine = new StreamRevealEngine("", true, 0);
    hardEngine.sync(huge, true, 33);
    const hardSnap = hardEngine.step(16, 49);
    expect(huge.length - hardSnap.cursor).toBeLessThanOrEqual(LIVE_LAG_UNIT_HARD_CEILING);
    expect(hardSnap.cursor).toBeGreaterThan(0);
  });

  test("双档滞回防抖：积压在 320 附近反复震荡时，250ms 内不会反复切换追赶档位", () => {
    const engine = new StreamRevealEngine("初始文本内容", true, 0);
    let source = "初始文本内容";
    let now = 0;

    // 注入 380 字触发进入追赶档
    now += 32;
    source += "甲".repeat(380);
    engine.sync(source, true, now);
    now += 16;
    engine.step(16, now);
    expect(engine.isCatchingUp()).toBe(true);

    // 持续推进直到自然退出追赶档（满足 250ms 退出保持窗）
    let exitAt = -1;
    for (let i = 0; i < 120; i += 1) {
      now += 16;
      if (i % 10 === 0) {
        source += "乙";
        engine.sync(source, true, now);
      }
      engine.step(16, now);
      if (!engine.isCatchingUp()) {
        exitAt = now;
        break;
      }
    }
    expect(exitAt).toBeGreaterThan(0);

    // 刚退出后的 200ms 内，即使把积压反复顶到 360（>320 且 <900），滞回锁禁止立即重入
    let toggles = 0;
    let prevGear = engine.isCatchingUp();
    for (let elapsed = 16; elapsed <= 200; elapsed += 16) {
      now += 16;
      const curBacklog = source.length - engine.getSnapshot().cursor;
      if (curBacklog < 360) {
        source += "丙".repeat(360 - curBacklog);
        engine.sync(source, true, now);
      }
      engine.step(16, now);
      const gear = engine.isCatchingUp();
      if (gear !== prevGear) {
        toggles += 1;
        prevGear = gear;
      }
    }
    expect(toggles).toBe(0);
    expect(engine.isCatchingUp()).toBe(false);
  });

  test("流结束进入 settling 相位，在 90~260ms 内匀速滑完并保持 isAnimating=true 直到收官", () => {
    const text = "这是一段中等长度的中文回答，用于测试流式收尾排空的丝滑过渡与相位契约。";
    const engine = new StreamRevealEngine(text, true, 0);
    // 先跑几帧露出前一小段
    let now = 0;
    for (let i = 0; i < 4; i += 1) {
      now += 16;
      engine.step(16, now);
    }
    expect(engine.getSnapshot().cursor).toBeLessThan(text.length);

    // 结束流式
    engine.sync(text, false, now);
    expect(engine.getSnapshot().phase).toBe("settling");
    expect(engine.getSnapshot().isAnimating).toBe(true);

    const startSettle = now;
    let frames = 0;
    while (engine.hasWork() && frames < 40) {
      now += 16;
      const snap = engine.step(16, now);
      frames += 1;
      if (snap.cursor < text.length) {
        expect(snap.phase).toBe("settling");
        expect(snap.isAnimating).toBe(true);
      }
    }
    const elapsed = now - startSettle;
    expect(engine.getSnapshot().text).toBe(text);
    expect(engine.getSnapshot().phase).toBe("done");
    expect(engine.getSnapshot().isAnimating).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(48);
    expect(elapsed).toBeLessThanOrEqual(320);
  });

  test("UAX #29 字素簇安全：绝不劈开家庭 Emoji 👨‍👩‍👧‍👦、肤色修饰符或孤立高代理项", () => {
    const family = "Hi 👨‍👩‍👧‍👦 ok";
    // 家庭 Emoji 从 index 3 开始，长度 11 个 UTF-16 code units (3..14)
    for (let cut = 4; cut < 14; cut += 1) {
      const safe = clampToGraphemeBoundary(family, cut, false);
      expect(safe).toBe(3);
    }
    expect(clampToGraphemeBoundary(family, 14, false)).toBe(14);

    // 末尾孤立高代理项在未闭合流时被退回
    const dangling = "A\uD83D";
    expect(clampToGraphemeBoundary(dangling, dangling.length, false)).toBe(1);
    expect(clampToGraphemeBoundary(dangling, dangling.length, true)).toBe(2);
  });

  test("RikkaHub [citation,domain](#8905) 原子显现：未闭合期间暂扣，闭合即整块释放，超 280ms 静默自动放行", () => {
    const engine = new StreamRevealEngine("参考资料", true, 0);
    let now = 0;
    for (let i = 0; i < 6; i += 1) {
      now += 16;
      engine.step(16, now);
    }
    expect(engine.getSnapshot().text).toBe("参考资料");

    // 推送半截引用语法（未闭合括号）
    now += 33;
    engine.sync("参考资料[citation,example.com](#890", true, now);
    now += 16;
    const held = engine.step(16, now);
    expect(held.text).toBe("参考资料");

    // 闭合括号到达后继续推进帧：绝不露出半截原文，到达闭合点即一次性原子显现整段引用
    now += 33;
    engine.sync("参考资料[citation,example.com](#8905)", true, now);
    let released = engine.getSnapshot();
    for (let i = 0; i < 12 && released.text !== "参考资料[citation,example.com](#8905)"; i += 1) {
      now += 16;
      released = engine.step(16, now);
      expect(
        released.text === "参考资料" || released.text === "参考资料[citation,example.com](#8905)",
      ).toBe(true);
    }
    expect(released.text).toBe("参考资料[citation,example.com](#8905)");

    // 测试静默超时安全阀（永远不闭合时超 280ms 强制放行绝不假死）
    const engine2 = new StreamRevealEngine("正文[未闭合引用", true, 0);
    for (let t = 16; t <= 80; t += 16) {
      engine2.step(16, t);
    }
    expect(engine2.getSnapshot().text).toBe("正文");
    // 模拟上游静默超过 280ms 后强制放行
    const forced = engine2.step(16, 360);
    expect(forced.text.length).toBeGreaterThan("正文".length);
  });

  test("流中静默宽限衰减：网络卡顿时不把缓冲区里的半句话憋住", () => {
    const text = "这是一段在流式途中突然遇到网络停顿的中文句子。";
    const engine = new StreamRevealEngine(text, true, 0);
    let now = 0;
    // 持续停顿 600ms（streaming 仍为 true），最终应平滑滑完已到达的全部文本
    for (let i = 0; i < 45; i += 1) {
      now += 16;
      engine.step(16, now);
    }
    expect(engine.getSnapshot().text).toBe(text);
  });

  test("非前缀变更（如正则改写或重新生成）无痛重锚定且不劈裂字素簇", () => {
    const engine = new StreamRevealEngine("旧内容一段文字", true, 0);
    engine.step(16, 16);
    engine.step(16, 32);

    const changed = engine.sync("全新生成", true, 64);
    expect(changed).toBe(true);
    expect(engine.getSnapshot().cursor).toBeLessThanOrEqual(4);

    // 替换文本在当前游标处恰好命中多码点 Emoji 时，必须退回安全字素边界
    const emojiEngine = new StreamRevealEngine("1234567890", true, 0);
    for (let t = 16; t <= 96; t += 16) emojiEngine.step(16, t);
    emojiEngine.sync("A👨‍👩‍👧‍👦Z", true, 112);
    const snap = emojiEngine.getSnapshot();
    expect(["", "A", "A👨‍👩‍👧‍👦", "A👨‍👩‍👧‍👦Z"].includes(snap.text)).toBe(true);

    engine.sync("静态替换", false, 80);
    expect(engine.getSnapshot().text).toBe("静态替换");
    expect(engine.getSnapshot().phase).toBe("done");
  });

  test("静态完成态（phase=done, streaming=false）收到原位追加前缀文本时立即同步不丢字", () => {
    const engine = new StreamRevealEngine("初始静态文本", false, 0);
    expect(engine.getSnapshot().text).toBe("初始静态文本");
    expect(engine.getSnapshot().phase).toBe("done");

    const changed = engine.sync("初始静态文本，补充一段新内容", false, 100);
    expect(changed).toBe(true);
    expect(engine.getSnapshot().text).toBe("初始静态文本，补充一段新内容");
    expect(engine.getSnapshot().phase).toBe("done");
  });

  test("块级公式 $$x$$ 闭合后紧跟中文不误判为新行内公式起手导致卡顿", () => {
    const full = "$$x$$。紧随其后的正常正文应该立刻流出。";
    const engine = new StreamRevealEngine(full, true, 0);
    let now = 0;
    for (let i = 0; i < 12; i += 1) {
      now += 16;
      engine.step(16, now);
    }
    // 192ms 内（远低于 260ms 扣留超时）就应已顺利越过 $$x$$ 流出后续正文
    expect(engine.getSnapshot().text.length).toBeGreaterThan("$$x$$。".length);
  });

  test("PLL 恒速巡航：面对 224ms 突发抖动分块保持零卡顿与平稳流速", () => {
    const chunk = "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸"; // 20 chars
    let source = chunk;
    const engine = new StreamRevealEngine(source, true, 0);
    const speeds: number[] = [];
    let midStalls = 0;

    for (let t = 16; t <= 2200; t += 16) {
      if (t % 224 === 0) {
        source += chunk;
        engine.sync(source, true, t);
      }
      const snap = engine.step(16, t);
      if (t >= 500 && t <= 2000) {
        if (snap.cursor >= source.length) midStalls += 1;
        speeds.push(snap.speedCps);
      }
    }

    const minSpeed = Math.min(...speeds);
    const maxSpeed = Math.max(...speeds);
    expect(midStalls).toBe(0);
    expect(maxSpeed / minSpeed).toBeLessThan(1.3);
  });

  test("remend 感知原子边界：长加粗句与表格行逐字丝滑流出，不整段憋住再瞬抛", () => {
    const bold = "**这是一段很长的加粗重点句子，应当逐字丝滑流出而不是整句憋住**";
    const engine = new StreamRevealEngine(bold, true, 0);
    let sawPartialBold = false;
    for (let t = 16; t <= 160; t += 16) {
      const snap = engine.step(16, t);
      if (snap.text.length > 4 && snap.text.length < bold.length) {
        sawPartialBold = true;
      }
    }
    expect(sawPartialBold).toBe(true);

    const tableRow = "| 参数项 | 数值说明与对比 | 备注信息说明 |";
    const tableEngine = new StreamRevealEngine(tableRow, true, 0);
    let sawPartialRow = false;
    for (let t = 16; t <= 160; t += 16) {
      const snap = tableEngine.step(16, t);
      if (snap.text.length > 4 && snap.text.length < tableRow.length) {
        sawPartialRow = true;
      }
    }
    expect(sawPartialRow).toBe(true);
  });

  test("围栏代码头行原子保护：```javascript 在换行前不露出 ```java 误导高亮", () => {
    const engine = new StreamRevealEngine("前文\n```java", true, 0);
    let now = 0;
    for (let i = 0; i < 6; i += 1) {
      now += 16;
      engine.step(16, now);
    }
    // 换行前不能暴露半截 ```java 语言名
    expect(engine.getSnapshot().text).toBe("前文\n");

    now += 33;
    engine.sync("前文\n```javascript\nconst a = 1;", true, now);
    for (let i = 0; i < 12; i += 1) {
      now += 16;
      const snap = engine.step(16, now);
      expect(snap.text.endsWith("```java")).toBe(false);
    }
    expect(engine.getSnapshot().text).toContain("```javascript\n");
  });

  test("闭环背压倍率：setRevealScale(0.55) 稳态推进不超过未缩放运行的 65%", () => {
    const chunk = "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸";
    let source = chunk.repeat(4);
    const baseline = new StreamRevealEngine(source, true, 0);
    const throttled = new StreamRevealEngine(source, true, 0);
    throttled.setRevealScale(0.55);

    let now = 0;
    for (let f = 1; f <= 30; f += 1) {
      now += 16;
      if (f % 6 === 0) {
        source += chunk;
        baseline.sync(source, true, now);
        throttled.sync(source, true, now);
      }
      baseline.step(16, now);
      throttled.step(16, now);
    }

    const baseCursor = baseline.getSnapshot().cursor;
    const throttledCursor = throttled.getSnapshot().cursor;
    expect(baseCursor).toBeGreaterThan(20);
    expect(throttledCursor).toBeLessThanOrEqual(Math.ceil(baseCursor * 0.65));
  });

  test(">200~400 tokens/s 超高速持续流（1400 chars/s）：即使施加强背压（0.55x）也绝不积压死锁触发 2400 字硬跳", () => {
    const engine = new StreamRevealEngine("", true, 0);
    engine.setRevealScale(0.55);

    // 模拟 33ms 一批、每批 46 字（≈1394 chars/s，约 350 tokens/s 英文极速流）持续 4 秒
    const batch = "FastModelTokenStreamOutputSegment46CharsLong! ";
    let source = "";
    let now = 0;
    let prevCursor = 0;
    let maxFrameStep = 0;
    let nextBatchAt = 33;

    while (now < 4000) {
      now += 16;
      if (now >= nextBatchAt) {
        source += batch;
        engine.sync(source, true, now);
        nextBatchAt += 33;
      }
      const snap = engine.step(16, now);
      const step = snap.cursor - prevCursor;
      if (step > maxFrameStep) maxFrameStep = step;
      prevCursor = snap.cursor;
      // 全程积压受控，绝不涨破 2400 硬顶
      expect(source.length - snap.cursor).toBeLessThan(1500);
    }

    // 单帧推进严格受在线速率上限约束（<= 3200 * 0.016 + 1 ≈ 53），绝无 800 字瞬移硬跳
    expect(maxFrameStep).toBeLessThanOrEqual(Math.ceil(MAX_LIVE_SPEED_CPS * 0.016) + 2);
    expect(prevCursor).toBeGreaterThan(source.length - 1200);
  });

  test("settling 收尾期原子语法保护：高速流结束排空最后积压时绝不裸露半截 [citation] 或围栏语言头", () => {
    const prefix = "高速回答正文前半部分内容，建立一定长度的水库。";
    const tail =
      "结论参见[citation,docs.anthropic.com](#42)，示例代码：\n```typescript\nconst ok = true;\n```";
    const full = prefix + tail;

    const engine = new StreamRevealEngine(full, true, 0);
    let now = 0;
    // 仅推进 3 帧使游标停留在前半段，随即结束流进入 settling 斜坡排空
    for (let i = 0; i < 3; i += 1) {
      now += 16;
      engine.step(16, now);
    }
    engine.sync(full, false, now);
    expect(engine.getSnapshot().phase).toBe("settling");

    while (engine.hasWork()) {
      now += 8;
      const snap = engine.step(8, now);
      // 任何一帧都不得切在 [citation,...](#42) 中间或 ```typescript 换行前
      expect(/\[citation[^\])]*$/.test(snap.text)).toBe(false);
      expect(/```[a-z]+$/.test(snap.text)).toBe(false);
    }
    expect(engine.getSnapshot().text).toBe(full);
    expect(engine.getSnapshot().phase).toBe("done");
  });

  test("750 tokens/s 超极速流（3000 chars/s）追赶阈值单调性：强背压下无进出档位高频震荡且可顺畅消纳积压", () => {
    const engine = new StreamRevealEngine("", true, 0);
    engine.setRevealScale(0.55);

    // 每 32ms 注入 96 字（= 3000 chars/s，约 750 tokens/s）持续 2.4 秒
    const batch = "UltraFastCerebrasGroqTokenChunkOf48Characters!! ".repeat(2);
    let source = "";
    let now = 0;
    let gearFlips = 0;
    let prevGear = engine.isCatchingUp();

    for (let f = 1; f <= 150; f += 1) {
      now += 16;
      if (f % 2 === 0) {
        source += batch;
        engine.sync(source, true, now);
      }
      const snap = engine.step(16, now);
      const gear = engine.isCatchingUp();
      if (gear !== prevGear) {
        gearFlips += 1;
        prevGear = gear;
      }
      expect(source.length - snap.cursor).toBeLessThan(LIVE_LAG_UNIT_HARD_CEILING);
    }

    // 严禁在 targetLag*1.5 > 900 时发生每 250ms 进出震荡（gearFlips <= 2）
    expect(gearFlips).toBeLessThanOrEqual(2);
  });

  test("方括号内含反引号（[``] 与 [`code`]）原子推进且不污染后续整行，长非链接方括号超 18 字即平滑直出", () => {
    const emptyBacktickInBracket = "前缀 [``] 紧随其后的正常正文必须零卡滞丝滑流出。";
    const engine = new StreamRevealEngine(emptyBacktickInBracket, true, 0);
    let now = 0;
    for (let f = 1; f <= 16; f += 1) {
      now += 16;
      const snap = engine.step(16, now);
      // 绝不暴露半截 `[` 或 `[`` 造成空代码胶囊挂载-销毁横跳
      expect(snap.text.endsWith("[`")).toBe(false);
      expect(snap.text.endsWith("[``")).toBe(false);
    }
    expect(engine.getSnapshot().text.length).toBeGreaterThan("前缀 [``] 紧随".length);

    const codeInBracket = "调用 [`useSmoothStreamText`] 实现丝滑渲染";
    const engine2 = new StreamRevealEngine("调用 [`useSmooth", true, 0);
    for (let t = 16; t <= 64; t += 16) engine2.step(16, t);
    expect(engine2.getSnapshot().text).toBe("调用 ");
    engine2.sync(codeInBracket, true, 80);
    for (let t = 96; t <= 360; t += 16) engine2.step(16, t);
    expect(engine2.getSnapshot().text).toContain("[`useSmoothStreamText`]");

    const longPlainBracket = "说明 [这是一段超过二十八个字符的普通方括号补充注释而不是链接锚点";
    const engine3 = new StreamRevealEngine(longPlainBracket, true, 0);
    for (let t = 16; t <= 220; t += 16) engine3.step(16, t);
    // 无需等 260ms 静默，超 24 字即带 `[` 平滑直出不憋段
    expect(engine3.getSnapshot().text.startsWith("说明 [这是")).toBe(true);
  });

  test("起手行内定界符（**bold** / *italic* / `code` / ~~del~~）携带首载荷字原子上屏，杜绝单帧裸定界符折行回跳", () => {
    const sample =
      "行尾临界文字 **重点加粗** 与 `inline_code` 以及 ~~删除线~~ 和 *斜体*、snake_case_identifier 连续输出。";
    const engine = new StreamRevealEngine(sample, true, 0);
    let now = 0;
    const snapshots: string[] = [];
    while (engine.hasWork() && now < 2400) {
      now += 8;
      const snap = engine.step(8, now);
      if (snap.changed) snapshots.push(snap.text);
    }
    expect(snapshots[snapshots.length - 1]).toBe(sample);
    for (const s of snapshots) {
      expect(s.endsWith(" **")).toBe(false);
      expect(s.endsWith(" *")).toBe(false);
      expect(s.endsWith(" `")).toBe(false);
      expect(s.endsWith(" ~~")).toBe(false);
    }
  });

  test("分块末尾恰落于 `$` 与 >60 字长链接 URL：零裸 `$` 泄漏、闭合 `$` 零误重开、长链接带图标一次性原子挂载零横跳", () => {
    // 1. SSE 分块末尾恰停在单 `$`
    const engine = new StreamRevealEngine("设变量 $", true, 0);
    let now = 0;
    for (let f = 1; f <= 6; f += 1) {
      now += 16;
      engine.step(16, now);
    }
    // 尚未见到 `$` 后继字符前暂扣 `$`，绝不先上屏裸 `$`
    expect(engine.getSnapshot().text).toBe("设变量 ");

    // 下一块送达完整短公式 `$x+1$，后文正常流出`
    now += 33;
    engine.sync("设变量 $x+1$，后文正常连续流出不憋字。", true, now);
    for (let f = 1; f <= 16; f += 1) {
      now += 16;
      const snap = engine.step(16, now);
      expect(snap.text.endsWith("$")).toBe(
        snap.text === "设变量 $x+1$",
      );
    }
    expect(engine.getSnapshot().text.startsWith("设变量 $x+1$，后文")).toBe(true);

    // 2. 长 URL（>56 字）Markdown 链接：不可见 `](https://...)` 全程原子扣留至 `)`，避免先渲染无图标纯文本再横跳 +18px
    const linkLabel = "[RikkaHub Desktop Release]";
    const longUrl = "(https://github.com/yuh-G/rikkahub-desktop/releases/tag/v2.0.0-preview-v8-smooth-stream-architecture)";
    expect(longUrl.length).toBeGreaterThan(80);
    const fullLinkText = `详见 ${linkLabel}${longUrl} 说明`;
    const linkEngine = new StreamRevealEngine(
      `详见 ${linkLabel}${longUrl.slice(0, 72)}`,
      true,
      0,
    );
    let linkNow = 0;
    for (let f = 1; f <= 10; f += 1) {
      linkNow += 16;
      const snap = linkEngine.step(16, linkNow);
      // URL 未闭合前不提前泄出半截 `](https://...`
      expect(snap.text.includes("](")).toBe(false);
    }
    linkNow += 33;
    linkEngine.sync(fullLinkText, true, linkNow);
    for (let f = 1; f <= 16; f += 1) {
      linkNow += 16;
      const snap = linkEngine.step(16, linkNow);
      if (snap.text.includes("](")) {
        expect(snap.text.includes(`${linkLabel}${longUrl}`)).toBe(true);
      }
    }
    expect(linkEngine.getSnapshot().text).toContain(`${linkLabel}${longUrl}`);
  });
});
