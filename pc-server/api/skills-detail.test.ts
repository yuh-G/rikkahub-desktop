// api/skills-detail.test.ts — 技能保存的两条数据安全锁:
// ①新建(createOnly)不得覆盖同名的已有技能(旧行为静默覆盖,原内容找不回来);
// ②改 frontmatter 的 name = 改名:整个目录(连随附文件)搬到新名下,助手已勾选的技能一并改名,
//   不留旧目录(旧行为是多出一个技能,打字途中停顿还会留下半截名字的目录)。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-skills-detail-test-"));

import type { State } from "../foundation/types";
import { skillsDir } from "../foundation/paths";
import { setState, state } from "../persistence/json-store";
import { handleSkillRoutes } from "./handlers/skills";
import { deletePcConversations, getConversationsDb, openConversationsDb } from "../conversations";

const priorState = state;
afterAll(() => {
  deletePcConversations(["c1"]);
  if (priorState) setState(priorState);
});

const skillMd = (name: string, body = "正文") => `---\nname: ${name}\ndescription: 测试技能\n---\n\n${body}\n`;

async function save(body: Record<string, unknown>): Promise<Response> {
  const url = new URL("http://127.0.0.1/api/skills/detail");
  const request = new Request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const res = await handleSkillRoutes(request, url, "skills/detail");
  if (!res) throw new Error("route not handled");
  return res;
}

beforeAll(() => {
  setState({ settings: { assistants: [{ id: "a1", enabledSkills: ["alpha", "other"] }] } } as unknown as State);
  // 一个固定过技能勾选的会话(D19:会话这份优先于助手默认),改名后也必须跟着改。
  openConversationsDb()
    .prepare("INSERT INTO pc_conversation (id, assistant_id, create_at, update_at, extension_selection) VALUES (?, ?, 0, 0, ?)")
    .run("c1", "a1", JSON.stringify({ enabledSkills: ["alpha"], mcpServers: [], enginePluginIds: [], quickMessageIds: [], mcpToolOverrides: {} }));
});

describe("skills/detail 保存", () => {
  test("新建不覆盖同名已有技能", async () => {
    expect((await save({ name: "alpha", content: skillMd("alpha", "原内容") })).status).toBe(200);
    const res = await save({ name: "alpha", content: skillMd("alpha", "模板"), createOnly: true });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { errorCode?: string }).errorCode).toBe("skill_name_taken");
    expect(readFileSync(join(skillsDir, "alpha", "SKILL.md"), "utf8")).toContain("原内容");
  });

  test("改名搬走整个目录,助手勾选同步改名", async () => {
    writeFileSync(join(skillsDir, "alpha", "helper.sh"), "echo hi");
    const res = await save({ name: "beta", content: skillMd("beta"), previousName: "alpha" });
    expect(res.status).toBe(200);
    expect(existsSync(join(skillsDir, "alpha"))).toBe(false);
    expect(existsSync(join(skillsDir, "beta", "helper.sh"))).toBe(true);
    expect(state.settings.assistants[0]!.enabledSkills).toEqual(["beta", "other"]);
    const row = getConversationsDb()!.prepare("SELECT extension_selection FROM pc_conversation WHERE id = 'c1'").get() as { extension_selection: string };
    expect(JSON.parse(row.extension_selection).enabledSkills).toEqual(["beta"]);
  });

  test("改成已被占用的名字被拒绝,两个技能都不动", async () => {
    await save({ name: "gamma", content: skillMd("gamma") });
    const res = await save({ name: "gamma", content: skillMd("gamma", "改"), previousName: "beta" });
    expect(res.status).toBe(409);
    expect(existsSync(join(skillsDir, "beta"))).toBe(true);
    expect(readFileSync(join(skillsDir, "gamma", "SKILL.md"), "utf8")).not.toContain("改");
  });

  test("普通保存(名字未变)照常覆盖写", async () => {
    const res = await save({ name: "gamma", content: skillMd("gamma", "新版"), previousName: "gamma" });
    expect(res.status).toBe(200);
    expect(readFileSync(join(skillsDir, "gamma", "SKILL.md"), "utf8")).toContain("新版");
  });
});
