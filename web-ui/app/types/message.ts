import type { MessageRole, TokenUsage } from "./core";
import type { UIMessageAnnotation } from "./annotations";
import type { ModelSnapshot } from "./dto";
import type { UIMessagePart } from "./parts";

/**
 * UI Message
 * @see ai/src/main/java/me/rerere/ai/ui/Message.kt - UIMessage
 */
export interface UIMessage {
  id: string;
  role: MessageRole;
  parts: UIMessagePart[];
  annotations: UIMessageAnnotation[];
  createdAt: string;
  finishedAt?: string | null;
  modelId?: string | null;
  modelSnapshot?: ModelSnapshot | null;
  usage?: TokenUsage | null;
  generationTimeMs?: number | null;
  lastUsage?: TokenUsage | null;
  stepCount?: number | null;
  translation?: string | null;
  isContextCheckpoint?: boolean;
}
