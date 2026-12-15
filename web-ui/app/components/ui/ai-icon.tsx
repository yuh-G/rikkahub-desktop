import * as React from "react";

import { type AIIconRole, iconForName } from "@server/assets/icon-rules";

import { RoleDefaultAvatar } from "~/components/ui/role-default-avatar";
import { cn } from "~/lib/utils";

export interface AIIconProps {
  name: string;
  role?: AIIconRole;
  size?: number;
  loading?: boolean;
  className?: string;
  imageClassName?: string;
}

export function AIIcon({
  name,
  role = "model",
  size = 24,
  loading = false,
  className,
  imageClassName,
}: AIIconProps) {
  const normalizedName = name.trim() || "auto";
  const hasPresetBrandIcon = React.useMemo(
    () => iconForName(normalizedName) !== null,
    [normalizedName],
  );
  const src = React.useMemo(
    () => `/api/ai-icon?name=${encodeURIComponent(normalizedName)}&role=${role}&v=4`,
    [normalizedName, role],
  );
  const [loadFailed, setLoadFailed] = React.useState(false);

  React.useEffect(() => {
    setLoadFailed(false);
  }, [src]);

  const useRoleDefault = !hasPresetBrandIcon || loadFailed;

  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full",
        !useRoleDefault && "bg-ai-icon-bg",
        loading && "animate-pulse",
        className,
        useRoleDefault && "rounded-full bg-transparent",
      )}
      style={{ width: size, height: size }}
      aria-label={normalizedName}
      title={normalizedName}
    >
      {useRoleDefault ? (
        <RoleDefaultAvatar role={role} compact={size <= 24} />
      ) : (
        <img
          src={src}
          alt={normalizedName}
          className={cn("h-[72%] w-[72%] object-contain", imageClassName)}
          loading="lazy"
          decoding="async"
          onError={() => {
            setLoadFailed(true);
          }}
        />
      )}
    </span>
  );
}
