// 模型与搜索引擎图标规则回归:既保证全量预置/搜索引擎在盘矢量图标 100% 命中,又验证词边界防误伤。
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

import { rootDir } from "../foundation/paths";
import {
  ASSISTANT_BAUHAUS_PRESET_COUNT,
  assistantBauhausPresetFromSeed,
  iconRules,
  MONOCHROME_INK_ICON_FILES,
  pickNonRepeatingAssistantId,
  resolveAssistantBauhausPresets,
  SQUARE_FULLBLEED_ICON_FILES,
} from "./icon-rules";
import { BUNDLED_DOMAIN_ICONS } from "./favicons";
import { fallbackRoleSvg, iconForName } from "./icons";

describe("iconForName", () => {
  test("Kimi 家族:官方 id 与裸 K 系列短名都命中", () => {
    expect(iconForName("kimi-k3")).toBe("kimi-color.svg");
    expect(iconForName("kimi-k2.7-code")).toBe("kimi-color.svg");
    expect(iconForName("kimi-latest")).toBe("kimi-color.svg");
    // 裸短名(聚合商列表/手动录入常见):词边界匹配
    expect(iconForName("k3")).toBe("kimi-color.svg");
    expect(iconForName("K3")).toBe("kimi-color.svg");
    expect(iconForName("k3.5")).toBe("kimi-color.svg");
    expect(iconForName("k4-preview")).toBe("kimi-color.svg");
  });

  test("不误伤近邻:k 前是字母时无词边界,o1/ling/exa 词边界严密", () => {
    expect(iconForName("grok-3")).toBe("grok.svg");
    expect(iconForName("grok3")).toBe("grok.svg");
    expect(iconForName("deepseek3")).toBe("deepseek-color.svg");
    expect(iconForName("deepseek-v3")).toBe("deepseek-color.svg");
    expect(iconForName("kling-video2")).toBe("kling-color.svg");
    expect(iconForName("multilingual-embed")).not.toBe("ling.png");
    expect(iconForName("example-service")).not.toBe("exa-color.svg");
  });

  test("moonshot 命中月之暗面供应商图标", () => {
    expect(iconForName("moonshot-v1-8k")).toBe("moonshot.svg");
    expect(iconForName("月之暗面")).toBe("moonshot.svg");
  });

  test("全量 19 类搜索引擎服务与 Rikka 品牌标全部命中真实在盘的矢量 SVG 图标", () => {
    const searchLabels = [
      "Bing",
      "智谱",
      "豆包",
      "Tavily",
      "Exa",
      "SearXNG",
      "LinkUp",
      "Brave",
      "秘塔",
      "Ollama",
      "Perplexity",
      "Firecrawl",
      "Jina",
      "博查",
      "Grok",
      "Tinyfish",
      "Serper",
      "DeepSeek",
      "Custom JS",
    ];
    for (const label of [...searchLabels, "Rikka", "auto"]) {
      const iconFile = iconForName(label);
      expect(iconFile).not.toBeNull();
      expect(iconFile!.endsWith(".svg")).toBe(true);
      expect(existsSync(resolve(rootDir, "icons", iconFile!))).toBe(true);
    }
  });

  test("iconRules / MONOCHROME / SQUARE_FULLBLEED / BUNDLED_DOMAIN_ICONS 引用的每一个在盘文件 100% 存在(防拼写漂移)", () => {
    for (const [, file] of iconRules) {
      expect(existsSync(resolve(rootDir, "icons", file))).toBe(true);
    }
    for (const file of MONOCHROME_INK_ICON_FILES) {
      expect(existsSync(resolve(rootDir, "icons", file))).toBe(true);
    }
    for (const file of SQUARE_FULLBLEED_ICON_FILES) {
      expect(existsSync(resolve(rootDir, "icons", file))).toBe(true);
    }
    for (const [, file, fromPublic] of BUNDLED_DOMAIN_ICONS) {
      const target = fromPublic
        ? resolve(rootDir, "web-ui", "public", file)
        : resolve(rootDir, "icons", file);
      expect(existsSync(target)).toBe(true);
    }
  });

  test("百度生态(文心 ERNIE / 千帆 / 百度)、裸 Claude 档次名及主流模型家族全覆盖且文件在盘", () => {
    const expectedPairs: Array<[string, string]> = [
      ["ERNIE-5.5-Flash-Preview", "wenxin-color.svg"],
      ["ERNIE-Light-DT-1.0", "wenxin-color.svg"],
      ["文心一言", "wenxin-color.svg"],
      ["百度千帆", "baiducloud-color.svg"],
      ["Baidu-OneAPI", "baidu-color.svg"],
      ["Opus 5.5", "claude-color.svg"],
      ["Fable 5.2 尝鲜", "claude-color.svg"],
      ["Vertex AI", "vertexai-color.svg"],
      ["mai-code-1.1-flash", "mai.svg"],
      ["phi-4-reasoning", "microsoft-color.svg"],
      ["azure", "azure-color.svg"],
      ["us.amazon.nova-pro-v1:0", "nova-color.svg"],
      ["amazon-bedrock", "bedrock-color.svg"],
      ["codestral-latest", "mistral-color.svg"],
      ["ministral-8b-latest", "mistral-color.svg"],
      ["sonar-reasoning-pro", "perplexity-color.svg"],
      ["c4ai-aya-vision-32b", "cohere-color.svg"],
      ["fw-nemotron-3-ultra-nvfp4", "nvidia-color.svg"],
      ["sensenova-6.8-flash-lite", "sensenova-color.svg"],
      ["yi-lightning", "yi-color.svg"],
      ["baichuan4-turbo", "baichuan-color.svg"],
      ["spark-max", "spark-color.svg"],
      ["solar-mini-4-5", "upstage-color.svg"],
      ["black-forest-labs/flux.1-dev", "flux.svg"],
      ["sora-2", "sora-color.svg"],
    ];
    for (const [name, expectedFile] of expectedPairs) {
      expect(iconForName(name)).toBe(expectedFile);
      expect(existsSync(resolve(rootDir, "icons", expectedFile))).toBe(true);
    }
  });

  test("预置供应商新类型:MiniMax/MIMO/智谱/Copilot/Vercel 图标命中", () => {
    expect(iconForName("MiniMax")).toBe("minimax-color.svg");
    expect(iconForName("MIMO")).toBe("xiaomimimo.svg");
    expect(iconForName("智谱")).toBe("zhipu-color.svg");
    expect(iconForName("Copilot")).toBe("github.svg");
    expect(iconForName("GitHub Copilot")).toBe("github.svg");
    expect(iconForName("Vercel")).toBe("vercel.svg");
  });

  test("腾讯混元新旗舰 hy3/hy4/hy-mt3:裸小写 id 命中混元标(词边界防误伤)", () => {
    expect(iconForName("hy3")).toBe("hunyuan-color.svg");
    expect(iconForName("hy4-preview")).toBe("hunyuan-color.svg");
    expect(iconForName("hy-mt3-pro")).toBe("hunyuan-color.svg");
    expect(iconForName("hunyuan-t1")).toBe("hunyuan-color.svg");
    expect(iconForName("shy")).not.toBe("hunyuan-color.svg");
  });

  test("Meta 系 muse-spark/glimmer:命中 meta 标(对齐 APP PATTERN_META)", () => {
    expect(iconForName("muse-spark")).toBe("meta-color.svg");
    expect(iconForName("muse-glimmer")).toBe("meta-color.svg");
    expect(iconForName("meta-llama-3")).toBe("meta-color.svg");
  });

  test("角色兜底 SVG:模型(棱镜C)、供应商(几何云A)、搜索引擎(星轨C)各具独立包豪斯造型且不含旧 #E9EAEE 单字母", () => {
    const modelSvg = fallbackRoleSvg("model");
    const providerSvg = fallbackRoleSvg("provider");
    const searchSvg = fallbackRoleSvg("search");

    expect(modelSvg).not.toBe(providerSvg);
    expect(modelSvg).not.toBe(searchSvg);
    expect(providerSvg).not.toBe(searchSvg);

    for (const svg of [modelSvg, providerSvg, searchSvg]) {
      expect(svg).toContain('viewBox="0 0 48 48"');
      expect(svg).not.toContain("#E9EAEE");
      expect(svg).not.toContain("<text");
    }
  });

  test("助手包豪斯随机种子:连续新建 30 次均分布在 0..5 且绝不与上一个重复", () => {
    let seq = 0;
    const fakeUuid = () => `ast-${++seq}-${Math.random().toString(36).slice(2, 10)}`;
    const createdIds: string[] = [];
    let prevPreset: number | undefined;

    for (let i = 0; i < 30; i++) {
      const nextId = pickNonRepeatingAssistantId(prevPreset, fakeUuid);
      const nextPreset = assistantBauhausPresetFromSeed(nextId);
      expect(nextPreset).toBeGreaterThanOrEqual(0);
      expect(nextPreset).toBeLessThan(ASSISTANT_BAUHAUS_PRESET_COUNT);
      if (prevPreset !== undefined) {
        expect(nextPreset).not.toBe(prevPreset);
      }
      createdIds.push(nextId);
      prevPreset = nextPreset;
    }

    // 存量碰撞消解:即便两个存量 ID 原始哈希相同,相邻项也会顺延错开
    const resolved = resolveAssistantBauhausPresets(["same-seed", "same-seed", "same-seed"]);
    // Map 同 key 合并,测不同 ID 但同哈希对
    let collidingPair: [string, string] | null = null;
    const seenByPreset = new Map<number, string>();
    for (let i = 0; i < 100; i++) {
      const candidate = `legacy-${i}`;
      const p = assistantBauhausPresetFromSeed(candidate);
      if (seenByPreset.has(p)) {
        collidingPair = [seenByPreset.get(p)!, candidate];
        break;
      }
      seenByPreset.set(p, candidate);
    }
    expect(collidingPair).not.toBeNull();
    const pairMap = resolveAssistantBauhausPresets(collidingPair!);
    expect(pairMap.get(collidingPair![0])).not.toBe(pairMap.get(collidingPair![1]));
    expect(resolved.size).toBe(1);
  });
});
