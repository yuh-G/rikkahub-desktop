// Read once at startup. Never turn an invalid setting into a disabled watchdog.
export function timeoutMs(value: string | undefined): number | undefined {
  if (!value || !/^\d+$/.test(value.trim())) return undefined;
  const ms = Number(value);
  return ms > 0 && ms <= 2_147_483_647 ? ms : undefined;
}

export const MODEL_HEADER_TIMEOUT_MS = timeoutMs(process.env.RIKKAHUB_MODEL_HEADER_TIMEOUT_MS) ?? 600_000;
export const MODEL_STREAM_IDLE_MS = timeoutMs(process.env.RIKKAHUB_MODEL_STREAM_IDLE_MS) ?? 120_000;
export const PI_HTTP_IDLE_MS = timeoutMs(process.env.RIKKAHUB_PI_HTTP_IDLE_MS);
