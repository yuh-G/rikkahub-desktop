// assets/icon-rules.ts — 纯浏览器安全(零 node: / bun: 依赖)的品牌图标匹配与默认头像种子算法。
// 供 pc-server(assets/icons.ts、assistant copy)与 web-ui(经 @server/assets/icon-rules)同源复用:
// 前端在首帧同步判定某名称是否存在在盘品牌矢量标,未命中时零网络请求直出主题自适应的包豪斯角色头像。

export type AIIconRole = "model" | "provider" | "search";

export const ASSISTANT_BAUHAUS_PRESET_COUNT = 6;

export const iconRules: ReadonlyArray<readonly [RegExp, string]> = [
  [/rikka|^auto$/i, "rikkahub.svg"],
  [/(?:^|[-_/\s])sora(?:$|[-_.\d\s])/i, "sora-color.svg"],
  [
    /(?:gpt|openai|chatgpt|chat-latest|codex|dall-?e|whisper|text-embedding-(?:3|ada))|(?:^|[-_/\s:])o[134](?:$|[-_.\d\s:])/i,
    "openai.svg",
  ],
  [/(?:gemini|nano-?banana|imagen|veo|lyria|learnlm)/i, "gemini-color.svg"],
  [/vertex-?ai|\bvertex\b/i, "vertexai-color.svg"],
  [/google/i, "google-color.svg"],
  [/claude|(?:^|[-_/\s])(?:opus|sonnet|haiku|fable|mythos)(?:$|[-_.\d\s])/i, "claude-color.svg"],
  [/anthropic/i, "anthropic.svg"],
  [/deepseek/i, "deepseek-color.svg"],
  // muse-spark/glimmer(Meta 系,对齐 APP PATTERN_META)落 meta 标。
  [/meta\b|(?<!o)llama|muse/i, "meta-color.svg"],
  [/grok/i, "grok.svg"],
  [/qwen|qwq|qvq|tongyi|通义|(?:^|[-_/\s])wanx?(?:$|[-_.\d\s])/i, "qwen-color.svg"],
  // 豆包与字节 Seed 视觉/视频系命中豆包专属标;火山引擎由下方 bytedance 规则承接。
  [/doubao|豆包|seedream|seedance/i, "doubao-color.svg"],
  [/openrouter/i, "openrouter.svg"],
  [/zhipu|智谱|glm|cogview|cogvideo|codegeex/i, "zhipu-color.svg"],
  [/mistral|mixtral|pixtral|codestral|ministral|voxtral|devstral|magistral/i, "mistral-color.svg"],
  // 腾讯混元:兼容官方短格式 hy3/hy4/hy-mt3 与中文「混元」,词边界防误伤 shy 等词。
  [/hunyuan|tencent|混元|\bhy(?:[3-9]|-mt\d|\d)\b/i, "hunyuan-color.svg"],
  [/gemma/i, "gemma-color.svg"],
  [/perplexity|(?:^|[-_/\s])(?:sonar|pplx)(?:$|[-_/\s])/i, "perplexity-color.svg"],
  [/aliyun|阿里云|百炼|dashscope/i, "alibabacloud-color.svg"],
  [/bytedance|火山|volcengine/i, "bytedance-color.svg"],
  [/silicon|硅基/i, "siliconflow.svg"],
  [/aihubmix/i, "aihubmix-color.svg"],
  [/ollama/i, "ollama.svg"],
  // GitHub Copilot 订阅预置显示名已精简为「Copilot」——不含 github 字串,须显式命中。
  [/github|copilot/i, "github.svg"],
  [/cloudflare/i, "cloudflare-color.svg"],
  [/minimax|\babab|hailuo|海螺/i, "minimax-color.svg"],
  [/xai/i, "xai.svg"],
  [/juhenext/i, "juhenext.png"],
  // 百度生态分层:文心/ERNIE 模型 -> wenxin,千帆云平台 -> baiducloud,通用百度 -> baidu。
  [/ernie|wenxin|文心/i, "wenxin-color.svg"],
  [/qianfan|baidu-?cloud|千帆/i, "baiducloud-color.svg"],
  [/baidu|百度/i, "baidu-color.svg"],
  // 微软 / MAI / Phi / Azure
  [/(?:^|[-_/\s])mai-(?:code|image|\d|[a-z])/i, "mai.svg"],
  [/microsoft|(?:^|[-_/\s])phi-[\da-z]/i, "microsoft-color.svg"],
  [/azure/i, "azure-color.svg"],
  // AWS Bedrock & Amazon Nova
  [/(?:^|[./:_-])nova-(?:pro|lite|micro|premier|canvas|reel|\d)/i, "nova-color.svg"],
  [/bedrock|\baws\b/i, "bedrock-color.svg"],
  // 裸 K 系列(词边界):Moonshot K3 起的短格式模型 id(如 "k3"/"k3.5")命中 Kimi 标。
  [/kimi|\bk[3-9](?:\.\d+)?\b/i, "kimi-color.svg"],
  [/moonshot|月之暗面/i, "moonshot.svg"],
  [/302/i, "302ai.svg"],
  [/step|阶跃/i, "stepfun-color.svg"],
  [/intern|书生/i, "internlm-color.svg"],
  [/cohere|command-[ra0-9]|command-.+|c4ai-|tiny-aya|\baya-(?:vision|expanse)/i, "cohere-color.svg"],
  [/tavern/i, "tavern.png"],
  [/cerebras/i, "cerebras-color.svg"],
  [/nvidia|nemotron|英伟达/i, "nvidia-color.svg"],
  [/ppio|派欧/i, "ppio-color.svg"],
  [/vercel/i, "vercel.svg"],
  [/groq/i, "groq.svg"],
  [/tokenpony|小马算力/i, "tokenpony.svg"],
  [/(?:^|[-_/\s])(?:ling|ring)(?![a-z])|inclusionai|百灵/i, "ling.png"],
  [/mimo|xiaomi|小米/i, "xiaomimimo.svg"],
  [/longcat/i, "longcat-color.svg"],
  [/sensenova|sensetime|sensechat|商汤|日日新/i, "sensenova-color.svg"],
  [/(?:^|[-_/\s])yi-(?:\d|lightning|large|medium|spark|vision|vl|coder)|01\.ai|zero-?one|零一万物/i, "yi-color.svg"],
  [/baichuan|百川/i, "baichuan-color.svg"],
  [/spark|xinghuo|iflytek|讯飞|星火/i, "spark-color.svg"],
  [/(?:open)?pangu|huawei|ascend|华为|盘古|昇腾/i, "huawei-color.svg"],
  [/upstage|(?:^|[-_/\s])solar-(?:mini|pro|\d)/i, "upstage-color.svg"],
  [/huggingface/i, "huggingface-color.svg"],
  [/together/i, "together-color.svg"],
  [/fireworks/i, "fireworks-color.svg"],
  [/(?:^|[-_/\s])flux(?:$|[-_.\d\s])|black-forest-labs/i, "flux.svg"],
  [/(?:^|[-_/\s])(?:kling|kolors)(?:$|[-_.\d\s])|可灵/i, "kling-color.svg"],
  [/stability|stable-diffusion|(?:^|[-_/\s])(?:sd3|sdxl)(?:$|[-_.\d\s])/i, "stability-color.svg"],
  [/elevenlabs/i, "elevenlabs.svg"],
  [/fish-?audio|fish\s*audio/i, "fish-audio.svg"],
  [/thinking-?machines|thinking\s*machines|inkling/i, "thinkingmachines.svg"],
  // 搜索引擎全量矢量图标
  [/linkup/i, "linkup.svg"],
  [/bing/i, "bing-color.svg"],
  [/tavily/i, "tavily-color.svg"],
  [/\bexa\b/i, "exa-color.svg"],
  [/brave/i, "brave.svg"],
  [/metaso|秘塔/i, "metaso.svg"],
  [/firecrawl/i, "firecrawl.svg"],
  [/jina/i, "jina.svg"],
  [/bocha|博查/i, "bocha-color.svg"],
  [/tinyfish/i, "tinyfish.svg"],
  [/serper/i, "serper.svg"],
  [/searxng/i, "searxng.svg"],
  [/custom[_\s-]*js/i, "custom-js.svg"],
  [/naapi|钠/i, "naapi.jpg"],
];

export function iconForName(name: string): string | null {
  return iconRules.find(([pattern]) => pattern.test(name))?.[1] ?? null;
}

/** 仅含纯黑(currentColor / black)路径的单色品牌标:去底托后在 .dark 深色画布下自动反色为柔亮银白。 */
export const MONOCHROME_INK_ICON_FILES: ReadonlySet<string> = new Set([
  "anthropic.svg",
  "elevenlabs.svg",
  "fish-audio.svg",
  "flux.svg",
  "github.svg",
  "grok.svg",
  "groq.svg",
  "linkup.svg",
  "moonshot.svg",
  "ollama.svg",
  "openai.svg",
  "openrouter.svg",
  "rikkahub.svg",
  "thinkingmachines.svg",
  "vercel.svg",
  "xai.svg",
  "xiaomimimo.svg",
]);

/** 满出血方形底图/矢量块图标:去圆底后赋予温和圆角避免直角生硬刺眼。 */
export const SQUARE_FULLBLEED_ICON_FILES: ReadonlySet<string> = new Set([
  "302ai.svg",
  "custom-js.svg",
  "juhenext.png",
  "ling.png",
  "naapi.jpg",
  "tavern.png",
]);

export function isMonochromeBrandIcon(iconFile: string | null | undefined): boolean {
  return Boolean(iconFile && MONOCHROME_INK_ICON_FILES.has(iconFile));
}

export function isSquareFullBleedBrandIcon(iconFile: string | null | undefined): boolean {
  return Boolean(iconFile && SQUARE_FULLBLEED_ICON_FILES.has(iconFile));
}

/** 按稳定种子(优先 assistant.id)映射为 0..5 共 6 款包豪斯助手默认头像编号(FNV-1a)。 */
export function assistantBauhausPresetFromSeed(seed: string): number {
  const normalized = seed.trim() || "default";
  let hash = 2166136261;
  for (let index = 0; index < normalized.length; index++) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % ASSISTANT_BAUHAUS_PRESET_COUNT;
}

/** 按列表顺序消解相邻碰撞:新建/复制助手已由 pickNonRepeatingAssistantId 原生避让相邻项;
 *  对升级前存量列表若偶发相邻哈希同号,顺延 +1 保证侧栏与设置列表相邻两项永不撞脸。 */
export function resolveAssistantBauhausPresets(assistantIds: readonly string[]): Map<string, number> {
  const presets = new Map<string, number>();
  let previous = -1;
  for (const rawId of assistantIds) {
    const id = rawId.trim();
    if (!id) continue;
    let preset = assistantBauhausPresetFromSeed(id);
    if (preset === previous) {
      preset = (preset + 1) % ASSISTANT_BAUHAUS_PRESET_COUNT;
    }
    presets.set(id, preset);
    previous = preset;
  }
  return presets;
}

/** 生成一个其包豪斯预设号随机抽取且避开指定邻居预设号(上一个/插入位两侧)的助手 ID。
 *  不向 avatar:{type:"dummy"} 塞额外私有字段,零 schema 侵入,天然兼容 APP 端 Avatar.Dummy 备份互导。 */
export function pickNonRepeatingAssistantId(
  avoidPresets: number | readonly number[] | null | undefined,
  generateId: () => string,
  random: () => number = Math.random,
): string {
  const avoidSet = new Set<number>();
  if (typeof avoidPresets === "number") {
    avoidSet.add(avoidPresets);
  } else if (Array.isArray(avoidPresets)) {
    for (const item of avoidPresets) {
      if (typeof item === "number") avoidSet.add(item);
    }
  }

  const allPresets = [0, 1, 2, 3, 4, 5];
  const candidates = allPresets.filter((item) => !avoidSet.has(item));
  const pool = candidates.length > 0 ? candidates : allPresets;
  const target = pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))] ?? 0;

  for (let attempt = 0; attempt < 256; attempt++) {
    const candidateId = generateId();
    if (assistantBauhausPresetFromSeed(candidateId) === target) {
      return candidateId;
    }
  }
  return generateId();
}
