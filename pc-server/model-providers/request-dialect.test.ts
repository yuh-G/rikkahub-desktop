// 统一请求方言基础常量与代际谓词单测（思考强度方言合成与挡位投影单测见 model-spec/）。
import { describe, expect, it } from "bun:test";
import {
  OPENAI_DEVELOPER_ROLE_ALLOWED,
  gemini3ThinkingLevelFor,
  isArkSeed2Model,
  isDashScopeEffortQwenModel,
  isGemini3ProModel,
  isKimiK26Model,
  isKimiK27Model,
  isKimiK3Model,
  isKimiReasoningModel,
  isKimiSamplingLockedModel,
  isMiMoOfficialHost,
  isOfficialOpenAiHost,
  isSamplingLockedModel,
  isThinkingLevelGeminiModel,
  isZhipuEffortModel,
  isZhipuForcedThinkingModel,
  isZhipuGlm53Model,
  isZhipuOfficialHost,
  openAiMaxTokensField,
  registeredOutputLimit,
  responsesHistoryReasoningAllowed,
} from "./request-dialect";

describe("request-dialect 统一请求方言基础事实", () => {
  it("developer 角色事实:恒不允许", () => {
    expect(OPENAI_DEVELOPER_ROLE_ALLOWED).toBe(false);
  });

  it("官方 OpenAI 系主机判定:api.openai.com 与 Azure OpenAI,其余(含国内生态)皆非", () => {
    expect(isOfficialOpenAiHost("api.openai.com")).toBe(true);
    expect(isOfficialOpenAiHost("my-rg.openai.azure.com")).toBe(true);
    expect(isOfficialOpenAiHost("evil-api.openai.com.cn")).toBe(false);
    expect(isOfficialOpenAiHost("openai.azure.com.evil.cn")).toBe(false);
    expect(isOfficialOpenAiHost("ark.cn-beijing.volces.com")).toBe(false);
    expect(isOfficialOpenAiHost("dashscope.aliyuncs.com")).toBe(false);
    expect(isOfficialOpenAiHost("api.siliconflow.cn")).toBe(false);
    expect(isOfficialOpenAiHost("openrouter.ai")).toBe(false);
    expect(isOfficialOpenAiHost("127.0.0.1")).toBe(false);
    expect(isOfficialOpenAiHost("")).toBe(false);
  });

  it("上限字段名:官方口 max_completion_tokens,其余 max_tokens", () => {
    expect(openAiMaxTokensField("api.openai.com")).toBe("max_completion_tokens");
    expect(openAiMaxTokensField("my-rg.openai.azure.com")).toBe("max_completion_tokens");
    expect(openAiMaxTokensField("ark.cn-beijing.volces.com")).toBe("max_tokens");
    expect(openAiMaxTokensField("dashscope.aliyuncs.com")).toBe("max_tokens");
    expect(openAiMaxTokensField("127.0.0.1")).toBe("max_tokens");
  });

  it("输出上限登记表:一手官方文档实证值", () => {
    expect(registeredOutputLimit("glm-5.3")).toBe(131_072);
    expect(registeredOutputLimit("glm-5.3-flash")).toBe(131_072);
    expect(registeredOutputLimit("GLM-5.3")).toBe(131_072);
    expect(registeredOutputLimit("gpt-5")).toBeNull();
    expect(registeredOutputLimit("")).toBeNull();
    expect(registeredOutputLimit("gpt-5.6-sol")).toBe(128_000);
    expect(registeredOutputLimit("gpt-5.6")).toBe(128_000);
    expect(registeredOutputLimit("gpt-6-astra")).toBe(128_000);
    expect(registeredOutputLimit("claude-opus-4-8")).toBe(128_000);
    expect(registeredOutputLimit("claude-opus-5-5")).toBe(128_000);
    expect(registeredOutputLimit("claude-sonnet-5-5")).toBe(128_000);
    expect(registeredOutputLimit("claude-opus-5")).toBe(128_000);
    expect(registeredOutputLimit("claude-sonnet-5")).toBe(128_000);
    expect(registeredOutputLimit("claude-opus-4-5")).toBeNull();
    expect(registeredOutputLimit("gemini-3.5-flash")).toBe(65_536);
    expect(registeredOutputLimit("gemini-3.5-pro")).toBeNull();
    expect(registeredOutputLimit("deepseek-flash")).toBe(384_000);
    expect(registeredOutputLimit("deepseek-v4.1-flash")).toBe(384_000);
    expect(registeredOutputLimit("glm-5.2")).toBe(131_072);
    expect(registeredOutputLimit("kimi-k3")).toBe(131_072);
    expect(registeredOutputLimit("k3")).toBe(131_072);
    expect(registeredOutputLimit("minimax-m3")).toBe(512_000);
    expect(registeredOutputLimit("step-3.7-flash")).toBe(262_144);
    expect(registeredOutputLimit("longcat-2.0")).toBe(131_072);
    expect(registeredOutputLimit("qwen3.8-max")).toBe(131_072);
    expect(registeredOutputLimit("qwen3.8-max-0902")).toBe(131_072);
  });

  it("thinkingLevel 系 Gemini 判定与档位表", () => {
    expect(isThinkingLevelGeminiModel("gemini-3-pro")).toBe(true);
    expect(isThinkingLevelGeminiModel("gemini-3.5-flash")).toBe(true);
    expect(isThinkingLevelGeminiModel("gemini-4-pro")).toBe(true);
    expect(isThinkingLevelGeminiModel("gemini-2.5-flash")).toBe(false);
    expect(isThinkingLevelGeminiModel("gemma-4-31b-it")).toBe(false);

    expect(isGemini3ProModel("gemini-3-pro-preview")).toBe(true);
    expect(isGemini3ProModel("gemini-3.5-pro")).toBe(true);
    expect(isGemini3ProModel("gemini-3.5-flash")).toBe(false);

    expect(gemini3ThinkingLevelFor("gemini-3-pro-preview", "minimal")).toBe("low");
    expect(gemini3ThinkingLevelFor("gemini-3-pro-preview", "medium")).toBe("high");
    expect(gemini3ThinkingLevelFor("gemini-3.5-flash", "minimal")).toBe("minimal");
    expect(gemini3ThinkingLevelFor("gemini-3.5-flash", "medium")).toBe("medium");
    expect(gemini3ThinkingLevelFor("gemini-3.5-flash", "max")).toBe("high");
  });

  it("历史 reasoning 项:仅官方主机回传", () => {
    expect(responsesHistoryReasoningAllowed("api.openai.com")).toBe(true);
    expect(responsesHistoryReasoningAllowed("my-rg.openai.azure.com")).toBe(true);
    expect(responsesHistoryReasoningAllowed("ark.cn-beijing.volces.com")).toBe(false);
    expect(responsesHistoryReasoningAllowed("open.bigmodel.cn")).toBe(false);
    expect(responsesHistoryReasoningAllowed("")).toBe(false);
  });

  it("Kimi / 智谱 / 火山 / 百炼 / 小米 MiMo 代际与主机谓词", () => {
    expect(isKimiK3Model("kimi-k3")).toBe(true);
    expect(isKimiK3Model("k3")).toBe(true);
    expect(isKimiK3Model("k3.5")).toBe(true);
    expect(isKimiK3Model("grok-3")).toBe(false);
    expect(isKimiK3Model("k30")).toBe(false);
    expect(isKimiK27Model("kimi-k2.7-code")).toBe(true);
    expect(isKimiK26Model("kimi-k2.6")).toBe(true);
    expect(isKimiSamplingLockedModel("kimi-k2.5")).toBe(true);
    expect(isKimiReasoningModel("k2.7-code-highspeed")).toBe(true);

    for (const id of ["o3", "o1-mini", "provider/o4-mini", "gpt-5", "kimi-k3", "kimi-k2.5"]) {
      expect(isSamplingLockedModel(id)).toBe(true);
    }
    for (const id of ["gpt-5.1", "gpt-4o", "kimi-latest"]) {
      expect(isSamplingLockedModel(id)).toBe(false);
    }

    expect(isZhipuEffortModel("glm-5.1")).toBe(false);
    expect(isZhipuEffortModel("glm-5.2")).toBe(true);
    expect(isZhipuGlm53Model("GLM-5.3-Flash")).toBe(true);
    expect(isZhipuForcedThinkingModel("glm-4.7")).toBe(true);
    expect(isZhipuOfficialHost("open.bigmodel.cn")).toBe(true);
    expect(isZhipuOfficialHost("api.z.ai")).toBe(true);
    expect(isArkSeed2Model("doubao-seed-2.0")).toBe(true);
    expect(isDashScopeEffortQwenModel("qwen3.8-max")).toBe(true);
    expect(isDashScopeEffortQwenModel("qwen3.5-397b-a17b")).toBe(false);
    expect(isMiMoOfficialHost("api.xiaomimimo.com")).toBe(true);
    expect(isMiMoOfficialHost("token-plan-cn.xiaomimimo.com")).toBe(true);
  });
});
