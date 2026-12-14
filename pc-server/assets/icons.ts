// assets/icons.ts — AI 品牌图标服务（lobehub 图标代理 + 本地缓存 + 兜底 SVG）
// 纪律：纯搬迁自 server.ts（阶段 5.3b），行为不变。

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { executableDir, rootDir } from "../foundation/paths";
import { mime } from "../api/request";

function fallbackSvg(name: string) {
  const first = (name.trim()[0] ?? "A")
    .toUpperCase()
    .replace("&", "&amp;")
    .replace("<", "&lt;")
    .replace(">", "&gt;")
    .replace("\"", "&quot;")
    .replace("'", "&apos;");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="32" fill="#E9EAEE"/><text x="32" y="38" font-family="system-ui, sans-serif" font-size="24" font-weight="600" text-anchor="middle" fill="#4E5969">${first}</text></svg>`;
}

const iconRules: Array<[RegExp, string]> = [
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

export function iconForName(name: string) {
  return iconRules.find(([pattern]) => pattern.test(name))?.[1] ?? null;
}

export async function serveAIIcon(name: string) {
  const iconName = iconForName(name);
  if (iconName) {
    const candidates = [
      resolve(executableDir, "icons", iconName),
      resolve(rootDir, "icons", iconName),
    ];
    const target = candidates.find((candidate) => existsSync(candidate));
    if (target) {
      return new Response(Bun.file(target), {
        headers: { "Content-Type": mime(target), "Cache-Control": "public, max-age=86400" },
      });
    }
  }
  return new Response(fallbackSvg(name), {
    headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=3600" },
  });
}
