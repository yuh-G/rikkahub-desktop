import { describe, expect, test } from "bun:test";
import { defaultSettings } from "../app-config/defaults";
import { buildNativeExportSettings, encodeSettingsForAndroid } from "../backup";
import {
  buildStarredPath,
  createGitHubStarService,
  RIKKAHUB_GITHUB_REPO,
} from "./github-star";

describe("updates/github-star", () => {
  test("buildStarredPath 严格校验 owner/repo 并阻断路径穿越", () => {
    expect(buildStarredPath(RIKKAHUB_GITHUB_REPO)).toBe("user/starred/yuh-G/rikkahub-desktop");
    expect(buildStarredPath("org/repo.name")).toBe("user/starred/org/repo.name");
    expect(buildStarredPath("yuh-G/rikkahub-desktop/../../user")).toBeNull();
    expect(buildStarredPath("../repos")).toBeNull();
    expect(buildStarredPath("./rikkahub-desktop")).toBeNull();
    expect(buildStarredPath("yuh-G/")).toBeNull();
    expect(buildStarredPath("/rikkahub-desktop")).toBeNull();
    expect(buildStarredPath("single-segment")).toBeNull();
  });

  test("无任何 GitHub 凭据时零网络请求静默返回 false", async () => {
    let fetchCalls = 0;
    const service = createGitHubStarService({
      env: {},
      probeGhToken: async () => null,
      fetchFn: async () => {
        fetchCalls += 1;
        return new Response(null, { status: 204 });
      },
    });

    expect(await service.checkStarred()).toBe(false);
    expect(await service.starRepository()).toBe(false);
    expect(fetchCalls).toBe(0);
  });

  test("仅 HTTP 204 视为已点亮，并发预检共享同一请求并按 TTL 缓存", async () => {
    let clock = 1_000;
    const requests: string[] = [];
    let statusToReturn = 404;

    const service = createGitHubStarService({
      env: {},
      now: () => clock,
      probeGhToken: async () => "gho_local_cli_token",
      fetchFn: async (url, init) => {
        requests.push(`${init.method ?? "GET"} ${url}`);
        return new Response(null, { status: statusToReturn });
      },
    });

    const [r1, r2] = await Promise.all([service.checkStarred(), service.checkStarred()]);
    expect(r1).toBe(false);
    expect(r2).toBe(false);
    expect(requests).toEqual(["GET https://api.github.com/user/starred/yuh-G/rikkahub-desktop"]);

    // 60s 内命中未点亮缓存，不重复发请求
    clock += 30_000;
    expect(await service.checkStarred()).toBe(false);
    expect(requests).toHaveLength(1);

    // 超过 60s 重新探测，200 不算已点亮，只有 204 才算已点亮
    clock += 31_000;
    statusToReturn = 200;
    expect(await service.checkStarred()).toBe(false);

    clock += 61_000;
    statusToReturn = 204;
    expect(await service.checkStarred()).toBe(true);

    // forceRefresh=true(关于页打开时实时对账)跳过 TTL 缓存立即反映用户在终端/网页取消 Star 的新状态
    statusToReturn = 404;
    expect(await service.checkStarred()).toBe(true);
    expect(await service.checkStarred(RIKKAHUB_GITHUB_REPO, { forceRefresh: true })).toBe(false);
  });

  test("环境变量 Token 权限不足时自动回退本机 gh CLI 凭据，且 PUT 携带 Content-Length: 0", async () => {
    const seenCalls: Array<{ method: string; auth: string; contentLength: string | null }> = [];
    let ghProbes = 0;

    const service = createGitHubStarService({
      env: { GH_TOKEN: "ghp_readonly_env_token" },
      probeGhToken: async () => {
        ghProbes += 1;
        return "gho_full_cli_token";
      },
      fetchFn: async (_url, init) => {
        const headers = new Headers(init.headers);
        const auth = headers.get("authorization") ?? "";
        seenCalls.push({
          method: init.method ?? "GET",
          auth,
          contentLength: headers.get("content-length"),
        });
        if (auth === "Bearer ghp_readonly_env_token") {
          return new Response(JSON.stringify({ message: "Resource not accessible" }), { status: 403 });
        }
        return new Response(null, { status: 204 });
      },
    });

    expect(await service.starRepository()).toBe(true);
    expect(ghProbes).toBe(1);
    expect(seenCalls).toEqual([
      {
        method: "PUT",
        auth: "Bearer ghp_readonly_env_token",
        contentLength: "0",
      },
      {
        method: "PUT",
        auth: "Bearer gho_full_cli_token",
        contentLength: "0",
      },
    ]);
    // star 成功后，后续 checkStarred 直接命中 true 缓存，零额外请求
    expect(await service.checkStarred()).toBe(true);
    expect(seenCalls).toHaveLength(2);
  });

  test("在途慢速 checkStarred(404) 晚于 starRepository(204) 返回时不会覆盖最新已点亮缓存", async () => {
    let resolveSlowGet: ((res: Response) => void) | null = null;

    const service = createGitHubStarService({
      env: { GH_TOKEN: "gho_token" },
      probeGhToken: async () => null,
      fetchFn: async (_url, init) => {
        if ((init.method ?? "GET") === "GET") {
          return new Promise<Response>((resolve) => {
            resolveSlowGet = resolve;
          });
        }
        return new Response(null, { status: 204 });
      },
    });

    const pendingCheck = service.checkStarred();
    await Promise.resolve();
    expect(await service.starRepository()).toBe(true);

    // 慢速 GET 此刻才返回旧的 404
    resolveSlowGet!(new Response(null, { status: 404 }));
    expect(await pendingCheck).toBe(true);
    expect(await service.checkStarred()).toBe(true);
  });

  test("导出安卓备份时剥离 PC-only 的 displaySetting.githubStarPromptDismissed，PC 备份则保留", () => {
    const pcSettings = {
      ...defaultSettings(),
      displaySetting: {
        ...defaultSettings().displaySetting,
        userNickname: "Mirsky",
        githubStarPromptDismissed: true,
      },
    };
    const androidOut = encodeSettingsForAndroid(pcSettings) as { displaySetting: Record<string, unknown> };
    expect(androidOut.displaySetting.githubStarPromptDismissed).toBeUndefined();
    expect(androidOut.displaySetting.userNickname).toBe("Mirsky");

    const pcNativeOut = buildNativeExportSettings(pcSettings);
    expect(pcNativeOut.displaySetting.githubStarPromptDismissed).toBe(true);
  });
});
