import * as React from "react";

import {
  type AIIconRole,
  iconForName,
  isMonochromeBrandIcon,
  isSquareFullBleedBrandIcon,
} from "@server/assets/icon-rules";

import { RoleDefaultAvatar } from "~/components/ui/role-default-avatar";
import { cn } from "~/lib/utils";
import { appendWebAuthQuery } from "~/services/api";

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
  const matchedIcon = React.useMemo(() => iconForName(normalizedName), [normalizedName]);
  const hasPresetBrandIcon = matchedIcon !== null;
  const isMonochrome = isMonochromeBrandIcon(matchedIcon);
  const isSquareFullBleed = isSquareFullBleedBrandIcon(matchedIcon);
  const src = React.useMemo(
    () => appendWebAuthQuery(`/api/ai-icon?name=${encodeURIComponent(normalizedName)}&role=${role}&v=4`),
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
        "inline-flex shrink-0 items-center justify-center overflow-hidden bg-transparent",
        useRoleDefault
          ? "rounded-full"
          : isSquareFullBleed
            ? "rounded-[22%]"
            : "rounded-none",
        loading && "animate-pulse",
        className,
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
          data-monochrome-brand={isMonochrome ? "true" : undefined}
          className={cn(
            "h-[92%] w-[92%] object-contain",
            isMonochrome && "dark:invert dark:opacity-90",
            imageClassName,
          )}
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
