import * as React from "react";
import { Sparkles } from "lucide-react";
import { useTranslation } from "react-i18next";

import Markdown from "~/components/markdown/markdown";
import type { ReasoningPart as UIReasoningPart } from "~/types";
import Think from "~/assets/think.svg?react";
import { extractThinkingTitle } from "~/lib/utils";
import { useElapsedSeconds } from "~/hooks/use-elapsed-since";
import { useSmoothContainerFollow } from "~/hooks/use-smooth-container-follow";
import { useSmoothStreamText } from "~/hooks/use-smooth-stream-text";

import { useSettingsStore } from "~/stores";

import { ControlledChainOfThoughtStep } from "../chain-of-thought";

import { MOTION_DURATION_MS, prefersReducedMotion } from "~/lib/motion";

const TITLE_DWELL_MS = 420;
/** 多步工具循环中途穿插的短过渡思考驻留门控：不足该时长时仅在单行丝滑轮换标题与秒表，超过后才平滑展开预览框。 */
export const TRANSITIONAL_REASONING_DWELL_MS = 900;
const REASONING_PREVIEW_TRAJECTORY_CONFIG = {
  runwayPx: 26,
  runwayGuardPx: 2,
  minLagFloorPx: 12,
  seedCharsPerLine: 46,
  seedLineHeightPx: 16.5,
} as const;

/**
 * Open-Claude-UI 同格双层交叠升降状态行（grid-area: 1 / 1）：
 * 旧状态 180ms 上滑退场 (--ds-ease-fall)，新状态 240ms 上浮入场 (--ds-ease-rise)，
 * 右侧耗时秒表横坐标零抖动。
 */
function StatusPhraseSwap({ phraseKey, text }: { phraseKey: string; text: string }) {
  const [current, setCurrent] = React.useState({ key: phraseKey, text });
  const [exiting, setExiting] = React.useState<{ key: string; text: string } | null>(null);
  const currentRef = React.useRef(current);
  currentRef.current = current;
  const seqRef = React.useRef(0);
  const timerRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    const prev = currentRef.current;
    if (phraseKey === prev.key && text === prev.text) return;
    if (phraseKey === prev.key) {
      // 同语义键仅秒数更新（如 2s → 3s）：原地静默刷新，不重播升降动画
      setCurrent({ key: phraseKey, text });
      return;
    }
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (prefersReducedMotion()) {
      setExiting(null);
      setCurrent({ key: phraseKey, text });
      return;
    }
    seqRef.current += 1;
    const exitItem = { key: `${prev.key}-exit-${seqRef.current}`, text: prev.text };
    setExiting(exitItem);
    setCurrent({ key: phraseKey, text });
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setExiting((old) => (old?.key === exitItem.key ? null : old));
    }, MOTION_DURATION_MS.fast + 30);
  }, [phraseKey, text]);

  React.useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    [],
  );

  return (
    <span className="rk-status-swap flex-1 min-w-0 text-foreground text-xs font-medium">
      {exiting ? (
        <span key={exiting.key} aria-hidden className="rk-status-layer rk-status-exit-quiet">
          {exiting.text}
        </span>
      ) : null}
      <span
        key={current.key}
        className={exiting ? "rk-status-layer rk-status-enter-quiet" : "rk-status-layer"}
      >
        {current.text}
      </span>
    </span>
  );
}

interface ReasoningStepPartProps {
  reasoning: UIReasoningPart;
  /** 消息级生成态(服务端实时真值)。思考卡的活动态由此驱动——此前用
   *  `reasoning.finishedAt == null` 推断,进程被杀遗留的孤儿思考卡会被当成
   *  "正在思考"而永远转圈/秒数永增;finishedAt 为 null 只代表
   *  "从未收到终局",不代表"此刻还在跑"。 */
  messageLoading?: boolean;
  /** 后继步骤或正文是否已到达：流式多步衔接空窗期间保持预览展开，直到后继到达或回合结束再优雅折叠。 */
  hasSuccessor?: boolean;
  /** 是否处于多步工具调用循环中途的过渡思考（前序已有步骤/工具）：短促过渡思考先保持单行安静，满驻留阈值再展开预览。 */
  isTransitional?: boolean;
  isFirst?: boolean;
  isLast?: boolean;
}

enum ReasoningCardState {
  Collapsed = "collapsed",
  Preview = "preview",
  Expanded = "expanded",
}

export function ReasoningStepPart({
  reasoning,
  messageLoading,
  hasSuccessor = false,
  isTransitional = false,
  isFirst,
  isLast,
}: ReasoningStepPartProps) {
  const loading = Boolean(messageLoading) && reasoning.finishedAt == null;
  const smooth = useSmoothStreamText(reasoning.reasoning, { streaming: loading });
  const { t } = useTranslation("message");
  const displaySetting = useSettingsStore((state) => state.settings?.displaySetting);
  const userToggledRef = React.useRef(false);
  const [expandState, setExpandState] = React.useState<ReasoningCardState>(() =>
    loading && !isTransitional ? ReasoningCardState.Preview : ReasoningCardState.Collapsed,
  );
  // 标题只在流式中展示:完成态(历史消息批量挂载)跳过全文逐行扫描。
  const rawThinkingTitle = React.useMemo(
    () => (loading ? extractThinkingTitle(reasoning.reasoning) : null),
    [loading, reasoning.reasoning],
  );

  // 420ms 标题最小驻留节流：防止高频加粗小标题闪换；终局（loading→false）立即切换不等待
  const [throttledTitle, setThrottledTitle] = React.useState<string | null>(rawThinkingTitle);
  const lastTitleSwapRef = React.useRef(0);
  React.useEffect(() => {
    if (!loading) {
      setThrottledTitle(null);
      return;
    }
    if (rawThinkingTitle === throttledTitle) return;
    const now = performance.now();
    const elapsed = now - lastTitleSwapRef.current;
    if (throttledTitle === null || elapsed >= TITLE_DWELL_MS) {
      lastTitleSwapRef.current = now;
      setThrottledTitle(rawThinkingTitle);
      return;
    }
    const timer = window.setTimeout(() => {
      lastTitleSwapRef.current = performance.now();
      setThrottledTitle(rawThinkingTitle);
    }, TITLE_DWELL_MS - elapsed);
    return () => window.clearTimeout(timer);
  }, [loading, rawThinkingTitle, throttledTitle]);

  const showThinkingTitle = loading && throttledTitle != null;

  React.useEffect(() => {
    if (loading) {
      if (userToggledRef.current) return undefined;
      if (!isTransitional) {
        setExpandState((state) =>
          state === ReasoningCardState.Collapsed ? ReasoningCardState.Preview : state,
        );
        return undefined;
      }
      // 多步工具循环中间的过渡思考：满 900ms 仍在持续深入推理时才平滑展开预览框，过滤掉几百毫秒的桥接思考伸缩
      const timer = window.setTimeout(() => {
        if (userToggledRef.current) return;
        setExpandState((state) =>
          state === ReasoningCardState.Collapsed ? ReasoningCardState.Preview : state,
        );
      }, TRANSITIONAL_REASONING_DWELL_MS);
      return () => window.clearTimeout(timer);
    }

    // 后继门控自动折叠：若整条消息仍在生成且尚未出现后继步骤/正文，先托住已展开的预览态防高度仰卧起坐；
    // 一旦后继到达或回合结束再优雅收起。用户主动点开/关上的状态始终保持原样。
    if (messageLoading && !hasSuccessor) return undefined;
    if (userToggledRef.current) return undefined;

    setExpandState((state) => {
      if (displaySetting?.autoCloseThinking === false) {
        return ReasoningCardState.Expanded;
      }
      return state === ReasoningCardState.Preview ? ReasoningCardState.Collapsed : state;
    });
    return undefined;
  }, [loading, isTransitional, messageLoading, hasSuccessor, displaySetting?.autoCloseThinking]);

  const onExpandedChange = (nextExpanded: boolean) => {
    userToggledRef.current = true;
    setExpandState(nextExpanded ? ReasoningCardState.Expanded : ReasoningCardState.Collapsed);
  };

  // 耗时口径与工具卡共用(useElapsedSeconds):不足 1 秒静默、定格进位显示 1 秒、1s tick。
  // live=loading:孤儿思考卡(消息不再生成)无终点即无时长,不再对墙钟走表。
  const duration = useElapsedSeconds(reasoning.createdAt, reasoning.finishedAt, loading);

  // 从预览态自动收起时,收拢过程中保持预览窗的限高:否则限高一摘,高度插值从全文高度起算,
  // 思考块会先猛地撑开再收回。
  const lastOpenStateRef = React.useRef(expandState);
  if (expandState !== ReasoningCardState.Collapsed) lastOpenStateRef.current = expandState;
  const preview =
    expandState === ReasoningCardState.Preview ||
    (expandState === ReasoningCardState.Collapsed && lastOpenStateRef.current === ReasoningCardState.Preview);

  const [previewScrollerEl, setPreviewScrollerEl] = React.useState<HTMLElement | null>(null);
  const [previewRunwayEl, setPreviewRunwayEl] = React.useState<HTMLElement | null>(null);
  useSmoothContainerFollow({
    scrollerEl: preview ? previewScrollerEl : null,
    runwayEl: preview ? previewRunwayEl : null,
    streaming: loading || smooth.isAnimating,
    enabled: preview,
    seedAtBottomOnMount: true,
    repinTolerancePx: 24,
    settleQuietMs: 620,
    trajectoryConfig: REASONING_PREVIEW_TRAJECTORY_CONFIG,
  });

  const labelKey = showThinkingTitle
    ? `title:${throttledTitle}`
    : loading
      ? "live:default"
      : "done:default";
  const labelText = showThinkingTitle
    ? throttledTitle
    : duration !== null
      ? t("message_parts.thinking_seconds", { seconds: duration })
      : t("message_parts.deep_thinking");

  return (
    <div data-part="reasoning" data-reasoning-loading={loading || undefined}>
      <ControlledChainOfThoughtStep
        expanded={expandState === ReasoningCardState.Expanded}
        onExpandedChange={onExpandedChange}
        animateContentOnMount={loading}
        isFirst={isFirst}
        isLast={isLast}
        active={loading}
        icon={
          loading ? (
            <Sparkles className="h-4 w-4 animate-pulse text-primary" />
          ) : (
            <Think className="h-4 w-4 text-primary" />
          )
        }
        label={<StatusPhraseSwap phraseKey={labelKey} text={labelText} />}
        extra={
          showThinkingTitle && duration !== null ? (
            <span className="shrink-0 text-muted-foreground text-xs tabular-nums">{duration}s</span>
          ) : undefined
        }
        contentVisible={expandState !== ReasoningCardState.Collapsed}
      >
        {/* 预览窗由统一的 FrameCoordinator 提词器引擎驱动恒速上滑，彻底替代 flex-col-reverse
            的逐行 1 帧硬跳；读写严格分离在 Phase 1/3 零强制 reflow，且内层滚轮回看不误解外层主对话。 */}
        <div
          ref={setPreviewScrollerEl}
          className={
            preview ? "styled-scrollbar relative max-h-24 overflow-y-auto overscroll-contain" : undefined
          }
        >
          <Markdown
            content={smooth.text}
            className="reasoning-markdown text-xs !leading-[1.03125rem] [&_*]:!leading-[1.03125rem] [&_li]:mt-1 [&_ol]:my-2 [&_p+p]:mt-2 [&_p]:my-1 [&_ul]:my-2"
            isAnimating={smooth.isAnimating}
            streamSpeedCpsRef={smooth.speedCpsRef}
            followSignal={smooth.followSignal}
          />
          {/* 预览窗提词器跑道：静息高度 0，仅在流式期间由跟随引擎临时加高 */}
          {preview ? <div ref={setPreviewRunwayEl} aria-hidden /> : null}
        </div>
      </ControlledChainOfThoughtStep>
    </div>
  );
}
