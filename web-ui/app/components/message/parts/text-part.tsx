import * as React from "react";

import Markdown from "~/components/markdown/markdown";
import { useSmoothStreamText } from "~/hooks/use-smooth-stream-text";

interface TextPartProps {
  text: string;
  isAnimating?: boolean;
  onClickCitation?: (id: string) => void;
  citationOrdinalMap?: Map<string, number>;
  citationInfoMap?: Map<string, string>;
}

// memo:MessageParts 重渲染时,未变更的文本块跳过 reconciliation,避免重建 <Markdown>
// 元素树。流式输出时只有正在生成的那条消息进 Markdown,其余文本块稳定不动。
export const TextPart = React.memo(function TextPart({
  text,
  isAnimating,
  onClickCitation,
  citationOrdinalMap,
  citationInfoMap,
}: TextPartProps) {
  const smooth = useSmoothStreamText(text, { streaming: Boolean(isAnimating) });
  if (!text && !smooth.text) return null;
  return (
    <div data-part="text" className="min-w-0 max-w-full">
      <Markdown
        content={smooth.text}
        className="message-markdown"
        isAnimating={smooth.isAnimating}
        streamSpeedCpsRef={smooth.speedCpsRef}
        followSignal={smooth.followSignal}
        onClickCitation={onClickCitation}
        citationOrdinalMap={citationOrdinalMap}
        citationInfoMap={citationInfoMap}
      />
    </div>
  );
});
