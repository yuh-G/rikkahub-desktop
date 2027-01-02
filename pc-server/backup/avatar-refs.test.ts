// issue4 回归网:头像引用跨端双向改写与订阅凭据隔离(专题3 H-1 + 第六章正向白名单契约)。
//   PC→APP:avatar.type FQN 化 + /api/files/<id>/content 反写安卓 upload URI + OAuth refresh token 剥离
//   APP→PC:FQN 回短格式 + file:///…/upload/<name> 改写 /api/files/<id>/content
//   PC→PC:原生快照保留 OAuth 凭据与桌面端完整字段
import { describe, expect, test } from "bun:test";

import { defaultSettings } from "../app-config/defaults";
import { CHATGPT_SIWC_PROVIDER_ID } from "../model-providers/catalog";
import { rewriteAndroidFileUrlsDeep } from "./file-refs";
import {
  buildPcBackupManifestV3,
  decodeAndMergeAndroidSettingsIntoPc,
  encodeSettingsForAndroid,
  rewritePcUrlsToAndroidUpload,
} from "./index";

const IMAGE_FQN = "me.rerere.rikkahub.data.model.Avatar.Image";
const ASSISTANT_ID = "11111111-1111-4111-8111-000000000001";
const CODEX_ID = "98d0557b-0700-41e5-b1d6-ee875a53ae5a";
const MODEL_ID = "22222222-2222-4222-8222-000000000002";

describe("PC→APP:导出侧头像改写", () => {
  test("助手与用户头像:类型 FQN 化 + url 反写为安卓 upload URI", () => {
    const base = defaultSettings();
    const settings = {
      ...base,
      assistants: [
        {
          ...base.assistants[0]!,
          id: ASSISTANT_ID,
          avatar: { type: "url", url: "/api/files/7/content" },
        },
      ],
      displaySetting: {
        ...base.displaySetting,
        userAvatar: { type: "url", url: "/api/files/7/content" },
      },
    };
    const rewritten = encodeSettingsForAndroid(settings as any, {
      backupNameById: new Map([[7, "avatar.png"]]),
    }) as any;
    const expected = {
      type: IMAGE_FQN,
      url: "file:///data/user/0/me.rerere.rikkahub/files/upload/avatar.png",
    };
    expect(rewritten.assistants[0].avatar).toEqual(expected);
    expect(rewritten.displaySetting.userAvatar).toEqual(expected);
  });

  test("backupNameById 未命中的 id 原样保留(附件缺失不产出悬空 file:// 引用)", () => {
    const out = rewritePcUrlsToAndroidUpload(
      JSON.stringify({ url: "/api/files/99/content" }),
      new Map([[7, "avatar.png"]]),
    );
    expect(JSON.parse(out).url).toBe("/api/files/99/content");
  });
});

describe("APP→PC:导入侧头像改写", () => {
  test("FQN 回短格式 + file:// upload URI 改写为 /api/files/<id>/content", () => {
    const { mergedSettings } = decodeAndMergeAndroidSettingsIntoPc(
      defaultSettings(),
      {
        assistants: [
          {
            id: ASSISTANT_ID,
            name: "手机助手",
            avatar: {
              type: IMAGE_FQN,
              url: "file:///data/user/0/me.rerere.rikkahub/files/upload/abc-123.png",
            },
          },
        ],
        displaySetting: {
          userAvatar: {
            type: IMAGE_FQN,
            url: "file:///data/user/0/me.rerere.rikkahub/files/upload/abc-123.png",
          },
        },
      },
      {
        androidFilenameToPcId: new Map([["abc-123.png", 3]]),
      },
    );
    const expected = { type: "url", url: "/api/files/3/content" };
    const assistant = mergedSettings.assistants.find((a) => a.id === ASSISTANT_ID);
    expect(assistant?.avatar).toEqual(expected);
    expect(mergedSettings.displaySetting.userAvatar).toEqual(expected);
  });

  test("fileSchemeOnly:普通文本里碰巧出现 upload/<名字> 不被误改", () => {
    const out = rewriteAndroidFileUrlsDeep(
      { systemPrompt: "see upload/abc-123.png for details" },
      new Map([["abc-123.png", 3]]),
      { fileSchemeOnly: true },
    ) as { systemPrompt: string };
    expect(out.systemPrompt).toBe("see upload/abc-123.png for details");
  });

  test("/data/data 前缀(部分 ROM 的 filesDir 直接路径)同样命中", () => {
    const out = rewriteAndroidFileUrlsDeep(
      { url: "file:///data/data/me.rerere.rikkahub/files/upload/abc-123.png" },
      new Map([["abc-123.png", 3]]),
      { fileSchemeOnly: true },
    ) as { url: string };
    expect(out.url).toBe("/api/files/3/content");
  });
});

describe("PC→APP vs PC→PC:订阅供应商 OAuth 凭证隔离策略", () => {
  test("PC→APP:带模型的 OAuth 供应商剥离 authMode/oauth 且置 enabled=false,ChatGPT SIWC 输出原生 type=chatgpt(credential=null),refresh token 永不外泄", () => {
    const base = defaultSettings();
    const out = encodeSettingsForAndroid({
      ...base,
      providers: [
        {
          id: CODEX_ID,
          name: "OpenAI Codex",
          type: "openai",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          apiKey: "",
          enabled: true,
          authMode: "oauth",
          oauthFlow: "openai-codex",
          oauth: {
            flow: "openai-codex",
            signedInAt: 1,
            credential: { type: "oauth", access: "acc", refresh: "ref-secret-codex", expires: 9999999999000 },
          },
          models: [{ id: MODEL_ID, modelId: "gpt-5.3-codex", displayName: "GPT-5.3 Codex" }],
        },
        {
          id: CHATGPT_SIWC_PROVIDER_ID,
          name: "ChatGPT",
          type: "openai",
          baseUrl: "https://chatgpt.com/backend-api",
          apiKey: "",
          enabled: true,
          authMode: "oauth",
          oauthFlow: "openai-chatgpt",
          oauth: {
            flow: "openai-chatgpt",
            signedInAt: 1,
            credential: { type: "oauth", access: "acc2", refresh: "ref-secret-siwc", expires: 9999999999000 },
          },
          models: [],
        },
        {
          id: "33333333-3333-4333-8333-000000000003",
          name: "OpenAI",
          type: "openai",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-x",
          enabled: true,
          models: [],
        },
      ],
      chatModelId: MODEL_ID,
    } as any) as any;

    const text = JSON.stringify(out);
    expect(text).not.toContain("ref-secret-codex");
    expect(text).not.toContain("ref-secret-siwc");

    const codex = out.providers.find((p: any) => p.id === CODEX_ID);
    expect(codex).toBeDefined();
    expect(codex.authMode).toBeUndefined();
    expect(codex.oauth).toBeUndefined();
    expect(codex.enabled).toBe(false);
    expect(codex.apiKey).toBe("");

    const siwc = out.providers.find((p: any) => p.id === CHATGPT_SIWC_PROVIDER_ID);
    expect(siwc).toBeDefined();
    expect(siwc.type).toBe("chatgpt");
    expect(siwc.credential).toBeNull();

    expect(out.chatModelId).toBe(MODEL_ID);
    const plain = out.providers.find((p: any) => p.id === "33333333-3333-4333-8333-000000000003");
    expect(plain.apiKey).toBe("sk-x");
  });

  test("PC→PC:原生 pc-backup.json v3 完整保留 oauth 凭据(跨机恢复免重登)", () => {
    const base = defaultSettings();
    const manifest = buildPcBackupManifestV3(
      { items: ["DATABASE", "FILES"], includeDatabase: true, includeFiles: true },
      {
        ...base,
        providers: [
          {
            id: CODEX_ID,
            name: "Codex",
            type: "openai",
            baseUrl: "https://chatgpt.com/backend-api/codex",
            apiKey: "",
            enabled: true,
            authMode: "oauth",
            oauth: {
              flow: "openai-codex",
              signedInAt: 1,
              credential: { type: "oauth", access: "acc", refresh: "ref-secret", expires: 1 },
            },
            models: [],
          },
        ],
      } as any,
      {
        primaryUploadNameById: new Map(),
        usedUploadNamesLower: new Set(),
        attachments: [],
        manifestFiles: [],
        totalFilesInState: 0,
        missingSkipped: 0,
        orphanSkipped: 0,
      },
    );
    const providers = (manifest.state.settings as any).providers;
    expect(providers[0].oauth.credential.refresh).toBe("ref-secret");
  });
});
