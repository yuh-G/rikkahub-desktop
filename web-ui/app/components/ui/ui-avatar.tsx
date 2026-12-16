import { Avatar, AvatarFallback, AvatarImage } from "~/components/ui/avatar";
import {
  RoleDefaultAvatar,
  useAssistantBauhausPreset,
} from "~/components/ui/role-default-avatar";
import { resolveFileUrl } from "~/lib/files";
import type { AssistantAvatar } from "~/types";

export interface UIAvatarProps {
  name: string;
  avatar?: AssistantAvatar | null;
  size?: "default" | "sm" | "lg";
  role?: "user" | "assistant";
  /** role="assistant" 时用于稳定映射 6 款包豪斯灵眸预设的助手 ID。 */
  assistantId?: string | null;
  className?: string;
}

function getEmojiContent(avatar?: AssistantAvatar | null): string | null {
  if (!avatar || avatar.type === "dummy" || avatar.type === "url" || avatar.type === "image") {
    return null;
  }
  const content = typeof avatar.content === "string" ? avatar.content.trim() : "";
  if (content) return content;
  const rawValue = typeof (avatar as { value?: unknown }).value === "string"
    ? ((avatar as { value: string }).value).trim()
    : "";
  return rawValue || null;
}

function getAvatarImage(avatar?: AssistantAvatar | null): string | null {
  if (!avatar || avatar.type === "dummy" || avatar.type === "emoji") {
    return null;
  }
  const url = avatar.url?.trim();
  if (!url) {
    return null;
  }

  return resolveFileUrl(url);
}

export function UIAvatar({
  name,
  avatar,
  size = "default",
  role = "assistant",
  assistantId,
  className,
}: UIAvatarProps) {
  const imageUrl = getAvatarImage(avatar);
  const emoji = getEmojiContent(avatar);
  const needsAssistantPreset = role === "assistant" && !imageUrl && !emoji;
  const assistantPreset = useAssistantBauhausPreset(
    needsAssistantPreset ? assistantId : null,
    name,
  );

  // Radix Avatar keeps image loading state on the root; force remount when source changes.
  const avatarIdentity = `${role}:${assistantId ?? ""}:${avatar?.type ?? "dummy"}:${avatar?.url ?? ""}:${emoji ?? ""}:${name}`;

  return (
    <Avatar key={avatarIdentity} size={size} className={className}>
      {imageUrl ? <AvatarImage src={imageUrl} alt={name} /> : null}
      {emoji ? (
        <AvatarFallback>{emoji}</AvatarFallback>
      ) : (
        <AvatarFallback className="overflow-hidden bg-transparent p-0">
          <RoleDefaultAvatar role={role} assistantPreset={assistantPreset} />
        </AvatarFallback>
      )}
    </Avatar>
  );
}
