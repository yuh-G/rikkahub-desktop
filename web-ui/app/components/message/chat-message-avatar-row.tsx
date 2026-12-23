import { modelProviderName } from "~/lib/model-provider-name";
import { useTranslation } from "react-i18next";

import { AIIcon } from "~/components/ui/ai-icon";
import { UIAvatar } from "~/components/ui/ui-avatar";
import { getModelDisplayName } from "~/lib/display";
import { useSettingsStore } from "~/stores";
import type { AssistantProfile, MessageDto, ProviderModel } from "~/types";

export interface ChatMessageAvatarRowProps {
  message: MessageDto;
  hasMessageContent: boolean;
  loading: boolean;
  assistant?: AssistantProfile | null;
  model?: ProviderModel | null;
}

function formatMessageTimestamp(createdAt: string, locale?: string): string | null {
  const timestamp = Date.parse(createdAt);
  if (Number.isNaN(timestamp)) return null;

  return new Intl.DateTimeFormat(locale || undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(timestamp);
}

export function ChatMessageAvatarRow({
  message,
  hasMessageContent,
  loading,
  assistant,
  model,
}: ChatMessageAvatarRowProps) {
  const { t, i18n } = useTranslation(["common", "page", "settings"]);
  const displaySetting = useSettingsStore((state) => state.settings?.displaySetting);

  const details = displaySetting?.showModelDetails === true;
  const provider = useSettingsStore(({ settings }) =>
    details && settings && message.role === "ASSISTANT" && message.modelId
      ? modelProviderName(settings.providers, message.modelId)
      : undefined,
  );

  if (!hasMessageContent && !loading) {
    return null;
  }

  const createdAtLabel = formatMessageTimestamp(message.createdAt, i18n.language);

  if (message.role === "USER") {
    if (!displaySetting?.showUserAvatar) {
      return null;
    }

    const userName =
      displaySetting.userNickname.trim() ||
      t("page:conversations.user.default_name", { defaultValue: "User" });

    return (
      <div className="flex w-full justify-end px-1">
        <div className="flex items-center gap-2">
          <div className="min-w-0 text-right">
            <div className="truncate text-sm font-medium text-foreground/90">{userName}</div>
            {createdAtLabel ? (
              <div className="truncate text-mini tabular-nums text-[var(--ds-text-tertiary)]">{createdAtLabel}</div>
            ) : null}
          </div>
          <UIAvatar role="user" name={userName} avatar={displaySetting.userAvatar} className="size-9" />
        </div>
      </div>
    );
  }

  if (message.role !== "ASSISTANT" || (!model && !details)) {
    return null;
  }

  const showModelIcon = displaySetting?.showModelIcon !== false;
  const showModelName = details || displaySetting?.showModelName === true;
  if (!showModelIcon && !showModelName) {
    return null;
  }

  const useAssistantAvatar = assistant?.useAssistantAvatar === true;
  const defaultAssistantName = t("common:quick_jump.role_assistant", { defaultValue: "Assistant" });
  const assistantName = assistant?.name?.trim() || defaultAssistantName;
  const identified = model && provider != null && model.id === message.modelId;
  const modelName = model ? getModelDisplayName(model.displayName, model.modelId) : "";
  const unknown = details ? t("settings:general.opt.model_unknown") : "";
  const title = details
    ? [assistantName, identified && modelName || unknown].join(" — ") + " | " + (identified && provider || unknown)
    : useAssistantAvatar ? assistantName : modelName || defaultAssistantName;

  return (
    <div className="flex w-full justify-start px-1">
      <div className="flex min-w-0 items-center gap-2">
        {showModelIcon ? (
          useAssistantAvatar ? (
            <UIAvatar
              role="assistant"
              assistantId={assistant?.id}
              name={assistantName}
              avatar={assistant?.avatar}
              className="size-9"
            />
          ) : model && (!details || identified) ? (
            <AIIcon
              name={model.modelId}
              role="model"
              size={36}
              loading={loading}
              className="rounded-full bg-secondary"
              imageClassName="h-[72%] w-[72%]"
            />
          ) : null
        ) : null}
        {showModelName ? (
          <div className="min-w-0">
            <div className={details ? "wrap-anywhere text-sm font-medium text-foreground/90" : "truncate text-sm font-medium text-foreground/90"}>{title}</div>
            {createdAtLabel ? (
              <div className="truncate text-mini tabular-nums text-[var(--ds-text-tertiary)]">{createdAtLabel}</div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
