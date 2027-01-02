import { QueryClient } from "@tanstack/react-query";

/**
 * 全局唯一的 React Query 实例：
 * 供 `root.tsx` `<QueryClientProvider>` 与 `services/backup-refresh.ts`（备份恢复后刷新
 * `staleTime: Infinity` 的自定义字体目录 `@font-face` 等缓存）单源共享，避免循环依赖。
 */
export const appQueryClient = new QueryClient();
