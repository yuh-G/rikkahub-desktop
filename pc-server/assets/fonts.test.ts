import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { defaultSettings } from "../app-config/defaults";
import { normalizeState } from "../persistence/state-load";
import { listBuiltinFonts, listCustomFonts, listSystemFonts } from "./fonts";

describe("assets/fonts 启动期快路径与异步系统字体枚举", () => {
  test("默认界面字体保持空串(交由前端 var(--font-sans) 接管)，且 normalizeState 无状态收敛早期遗留 Noto Sans SC/微软雅黑出厂串但保留用户显式选择", () => {
    const defaults = defaultSettings();
    expect(defaults.displaySetting.uiFontFamily).toBe("");
    expect(defaults.displaySetting.uiFontFamilyCss).toBe("");

    // 早期未自定义的出厂默认串无损收敛至 ""
    const migratedLegacy = normalizeState({
      settings: {
        ...defaultSettings(),
        displaySetting: {
          ...defaultSettings().displaySetting,
          uiFontFamily: "Noto Sans SC",
          uiFontFamilyCss: "\"Noto Sans SC\", \"Microsoft YaHei\", sans-serif",
        },
      },
    });
    expect(migratedLegacy.settings.displaySetting.uiFontFamily).toBe("");
    expect(migratedLegacy.settings.displaySetting.uiFontFamilyCss).toBe("");

    // 用户在字体选择器主动选定的系统 Noto Sans SC 原样保留
    const explicitUserChoice = normalizeState({
      settings: {
        ...defaultSettings(),
        displaySetting: {
          ...defaultSettings().displaySetting,
          uiFontFamily: "system:Noto Sans SC",
          uiFontFamilyCss: "\"Noto Sans SC\", system-ui, sans-serif",
        },
      },
    });
    expect(explicitUserChoice.settings.displaySetting.uiFontFamily).toBe("system:Noto Sans SC");
    expect(explicitUserChoice.settings.displaySetting.uiFontFamilyCss).toBe(
      "\"Noto Sans SC\", system-ui, sans-serif",
    );
  });

  test("Windows 系统字体子进程枚举显式隐藏控制台黑框(windowsHide)并强制无 BOM UTF-8 输出防 CP936 中文乱码", () => {
    const src = readFileSync(resolve(import.meta.dir, "fonts.ts"), "utf8");
    expect(src).toContain("windowsHide: true");
    expect(src).toContain("[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)");
    expect(src).toContain("exitCode !== 0");
  });

  test("listBuiltinFonts 与 listCustomFonts 同步返回内置/自定义字体目录且不依赖系统字体枚举", () => {
    const builtin = listBuiltinFonts();
    const custom = listCustomFonts();
    expect(Array.isArray(builtin)).toBe(true);
    expect(builtin.length).toBeGreaterThan(0);
    expect(builtin.some((entry) => entry.cssName === "HarmonyOS Sans")).toBe(true);
    expect(Array.isArray(custom)).toBe(true);
  });

  test("listSystemFonts 异步非阻塞返回系统字体并按大小写不敏感剔除已包含的内置字体名", async () => {
    const exclude = new Set(["arial", "microsoft yahei"]);
    const [first, second] = await Promise.all([
      listSystemFonts(exclude),
      listSystemFonts(exclude),
    ]);
    expect(first.length).toBeGreaterThan(0);
    expect(second.length).toBe(first.length);
    for (const item of first) {
      expect(item.source).toBe("system");
      expect(exclude.has(item.cssName.toLowerCase())).toBe(false);
    }
  });
});
