import * as React from "react";
import { useTranslation } from "react-i18next";
import api from "~/services/api";
import { ImagePart } from "./image-part";

export function ReferencedImage({ conversationId, messageId, path }: {
  conversationId: string;
  messageId: string;
  path: string;
}) {
  const { t } = useTranslation("common");
  const [url, setUrl] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  return (
    <div className="min-w-0">
      <button
        type="button"
        disabled={loading}
        aria-expanded={!!url}
        className="cursor-pointer text-left text-xs break-all underline"
        dir="ltr"
        onClick={async () => {
          if (url) {
            setUrl("");
            return;
          }
          setLoading(true);
          setFailed(false);
          try {
            const result = await api.post<{ dataUrl: string }>(
              "conversations/" + encodeURIComponent(conversationId) + "/referenced-image",
              { messageId, path },
            );
            setUrl(result.dataUrl);
          } catch {
            setFailed(true);
          } finally {
            setLoading(false);
          }
        }}
      >
        {url ? "▾ " : "▸ "}{path}
      </button>
      {failed && <div role="status">{t("errors.read_image_failed")}</div>}
      {url && <div><ImagePart url={url} /></div>}
    </div>
  );
}
