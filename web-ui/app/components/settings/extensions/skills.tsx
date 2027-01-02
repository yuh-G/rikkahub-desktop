// components/settings/extensions/skills.tsx — 拓展 › 技能

import * as React from "react";
import { useTranslation } from "react-i18next";
import { Download, FilePlus2, Github, Loader2, TriangleAlert, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Notice } from "~/components/ui/notice";
import { Textarea } from "~/components/ui/textarea";
import { useAutosaveDraft } from "~/hooks/use-autosave-draft";
import { AutosaveStatusRow } from "~/components/settings/autosave-status";
import { copySkillDirName } from "~/lib/copy-name";
import { cn } from "~/lib/utils";
import api, { ApiError, appendWebAuthQuery } from "~/services/api";
import { confirmDialog } from "~/stores/confirm-store";
import {
  copyRowAction,
  deleteRowAction,
  SettingsAdvancedSection,
  SettingsDetailFooter,
  SettingsDetailHeader,
  SettingsEmpty,
  SettingsField,
  SettingsGroup,
  SettingsStack,
  textValue,
  useListReveal,
} from "~/components/settings/shared";
import { EditorShell, pullSettings, type SectionProps } from "~/components/settings/extensions/common";

interface SkillFileInfo {
  path: string;
  size: number;
  type: "file" | "directory";
}

interface SkillProfile {
  name: string;
  description: string;
  compatibility?: string;
  allowedTools?: string[];
  content?: string;
  // P4 规范化诊断(后端 listSkillsWithDiagnostics):available=false 表示引擎拒绝加载
  // (description 缺失);issues 是逐字镜像 pi 校验规则的英文技术文案,原样内联展示。
  available?: boolean;
  issues?: Array<{ level: "error" | "warning"; message: string }>;
}

// 会话内缓存(stale-while-revalidate):像 proxy.tsx 的 lastProxyStatus 一样,来回切二级标签时首帧
// 直接按已知列表与选中项原位画出,后台静默刷新;彻底消除切进技能页时先闪 1 帧「暂无技能」虚线框再跳出编辑器的抖动。
let cachedSkillsList: SkillProfile[] | null = null;
let cachedSelectedSkill = "";
const cachedSkillContent = new Map<string, string>();
const cachedSkillFiles = new Map<string, SkillFileInfo[]>();
const skillsCacheInvalidateListeners = new Set<() => void>();

/**
 * 备份恢复后清空技能页模块级缓存，并通知当前已挂载的技能设置页立即重新拉取。
 */
export function invalidateSkillsCache(): void {
  cachedSkillsList = null;
  cachedSelectedSkill = "";
  cachedSkillContent.clear();
  cachedSkillFiles.clear();
  for (const listener of skillsCacheInvalidateListeners) {
    try {
      listener();
    } catch (err) {
      console.error("Skills cache invalidate listener error:", err);
    }
  }
}

function resolveInitialSelectedSkill(list: SkillProfile[] | null): string {
  if (!list || list.length === 0) return "";
  if (cachedSelectedSkill && list.some((item) => item.name === cachedSelectedSkill)) {
    return cachedSelectedSkill;
  }
  return list[0].name;
}

export async function prefetchSkills(): Promise<void> {
  try {
    const list = await api.get<SkillProfile[]>("skills");
    cachedSkillsList = list;
    const target = resolveInitialSelectedSkill(list);
    cachedSelectedSkill = target;
    if (target && !cachedSkillContent.has(target)) {
      const [detail, fileList] = await Promise.all([
        api.get<SkillProfile>(`skills/${encodeURIComponent(target)}`).catch(() => null),
        api.get<{ files: SkillFileInfo[] }>(`skills/${encodeURIComponent(target)}/files`).catch(() => null),
      ]);
      if (detail) cachedSkillContent.set(target, detail.content ?? "");
      if (fileList) cachedSkillFiles.set(target, fileList.files);
    }
  } catch {
    // 预热失败静默忽略,进入技能页时由页面自身重试并报错
  }
}

interface SkillContentSeed {
  seq: number;
  value: string;
}

const SkillMarkdownField = React.memo(function SkillMarkdownField({
  seed,
  contentRef,
  onMarkDirty,
  description,
}: {
  seed: SkillContentSeed;
  contentRef: React.MutableRefObject<string>;
  onMarkDirty: () => void;
  description: string;
}) {
  const [draftText, setDraftText] = React.useState(seed.value);
  // 外部回填(切换技能/导入/服务端内容)按 seq 重置草稿:渲染期比对上一次 seq 派生 state。
  const [seedSeq, setSeedSeq] = React.useState(seed.seq);
  if (seedSeq !== seed.seq) {
    setSeedSeq(seed.seq);
    setDraftText(seed.value);
  }
  return (
    <SettingsGroup fields>
      <SettingsField label="SKILL.md" description={description}>
        <Textarea
          value={draftText}
          onChange={(event) => {
            const next = event.target.value;
            contentRef.current = next;
            onMarkDirty();
            setDraftText(next);
          }}
          className="h-96 max-h-[32rem] font-mono text-xs leading-relaxed"
        />
      </SettingsField>
    </SettingsGroup>
  );
});

/** 拓展 › 技能。 */
export function SkillsSection({ onSettings }: SectionProps) {
  const { t } = useTranslation();
  const initialSelected = resolveInitialSelectedSkill(cachedSkillsList);
  const initialContent = initialSelected ? (cachedSkillContent.get(initialSelected) ?? "") : "";
  const [skillsLoaded, setSkillsLoaded] = React.useState(cachedSkillsList !== null);
  const [skills, setSkills] = React.useState<SkillProfile[]>(() => cachedSkillsList ?? []);
  const [selected, setSelectedState] = React.useState(initialSelected);
  const setSelected = React.useCallback((next: string) => {
    cachedSelectedSkill = next;
    setSelectedState(next);
  }, []);
  const { flashId, reveal, clearFlash } = useListReveal();
  // 将逐字变化的 SKILL.md 草稿状态隔离在叶组件 SkillMarkdownField 内部，避免每次敲键重渲染整棵
  // EditorShell 双栏与左栏全部技能行的 Radix DropdownMenu。
  const contentRef = React.useRef(initialContent);
  const [contentSeed, setContentSeed] = React.useState<SkillContentSeed>(() => ({
    seq: 0,
    value: initialContent,
  }));
  const applyExternalContent = React.useCallback((nextText: string) => {
    if (nextText === contentRef.current) return;
    contentRef.current = nextText;
    setContentSeed((prev) => ({ seq: prev.seq + 1, value: nextText }));
  }, []);
  const [files, setFiles] = React.useState<SkillFileInfo[]>(() =>
    initialSelected ? (cachedSkillFiles.get(initialSelected) ?? []) : [],
  );
  const [githubUrl, setGithubUrl] = React.useState("");
  const [importing, setImporting] = React.useState(false);
  const [importingFile, setImportingFile] = React.useState(false);
  const [githubOpen, setGithubOpen] = React.useState(false);
  // 「高级设置」展开态:切换技能不收起,离开本页(重挂载)复位为收起。
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  // R8-2:防抖自动保存统一走共享三件套 hook(保存窗口内键击不丢,语义见 hook 文件头)。
  // 域7-1(3A):保存进行中 indicator 由 hook status 机驱动,不再手维护 saving state。
  // 刚点了「新建」、还没落盘:第一次保存不得覆盖已有同名技能。
  const creatingRef = React.useRef(false);
  // 编辑器里这份内容在磁盘上的目录名。保存时 frontmatter 的 name 与它不同 = 改名。
  const loadedNameRef = React.useRef<string | null>(initialSelected || null);
  const selectedRef = React.useRef(selected);
  selectedRef.current = selected;
  const autosave = useAutosaveDraft(
    async () => {
      const currentContent = contentRef.current;
      const name = textValue(parseSkillName(currentContent) || selected || "new-skill");
      const creating = creatingRef.current;
      // 改了 frontmatter 的 name = 改名(目录随之搬走),不是另建一个技能。
      const loaded = loadedNameRef.current;
      const previousName = !creating && loaded && loaded !== name ? loaded : undefined;
      try {
        await api.post("skills/detail", { name, content: currentContent, previousName, createOnly: creating || undefined });
      } catch (error) {
        if (error instanceof ApiError && error.errorCode === "skill_name_taken") {
          throw new Error(t("settings:mcp.skill_name_taken", { name }));
        }
        throw error;
      }
      creatingRef.current = false;
      // 落盘成功后再同步会话缓存:随后 load() 换新 selectedSkill 触发的回填 effect 读到的就是刚保存的内容,
      // 不会用旧缓存冲掉编辑器;改名时旧名条目一并移除。
      cachedSkillContent.set(name, currentContent);
      if (previousName) cachedSkillContent.delete(previousName);
      // selected 是发起这次保存时的选中项;保存途中用户切走了就不把选中项拽回来。
      const stillHere = selectedRef.current === selected;
      await load();
      // 保存途中用户已切到别的技能:不把选中项拽回来。
      if (stillHere) {
        loadedNameRef.current = name;
        setSelected(name);
      }
    },
    { delayMs: 900, errorLabel: t("settings:subnav.extensions.skills") },
  );

  const load = React.useCallback(async () => {
    const list = await api.get<SkillProfile[]>("skills");
    cachedSkillsList = list;
    setSkills(list);
    setSkillsLoaded(true);
    if (!selected && list[0]) setSelected(list[0].name);
  }, [selected, setSelected]);

  React.useEffect(() => {
    void load();
  }, [load]);

  React.useEffect(() => {
    const onCacheInvalidated = () => {
      setFiles([]);
      void api
        .get<SkillProfile[]>("skills")
        .then((list) => {
          cachedSkillsList = list;
          setSkills(list);
          setSkillsLoaded(true);
          const current = selectedRef.current;
          const next = current && list.some((s) => s.name === current) ? current : (list[0]?.name ?? "");
          setSelected(next);
          if (!next) {
            loadedNameRef.current = null;
            applyExternalContent("");
          }
        })
        .catch(() => {
          /* ignore */
        });
    };
    skillsCacheInvalidateListeners.add(onCacheInvalidated);
    return () => {
      skillsCacheInvalidateListeners.delete(onCacheInvalidated);
    };
  }, [applyExternalContent, setSelected]);

  const selectedSkill = skills.find((skill) => skill.name === selected);
  const hasSelectedSkill = Boolean(selectedSkill);

  React.useEffect(() => {
    if (!selected) return;
    if (!hasSelectedSkill) {
      setFiles([]);
      return;
    }
    const cachedText = cachedSkillContent.get(selected);
    if (cachedText !== undefined && !autosave.isDirty()) {
      loadedNameRef.current = selected;
      applyExternalContent(cachedText);
    }
    const cachedFiles = cachedSkillFiles.get(selected);
    if (cachedFiles !== undefined) {
      setFiles(cachedFiles);
    }
    api
      .get<SkillProfile>(`skills/${encodeURIComponent(selected)}`)
      .then((skill) => {
        const nextText = skill.content ?? "";
        cachedSkillContent.set(selected, nextText);
        // 编辑中(含保存窗口内的键击)不回填服务端内容:每次 autosave → load() 都会换新
        // selectedSkill 触发本 effect,无守卫会把在飞键击冲掉(R8-2 病根)。
        if (autosave.isDirty()) return;
        loadedNameRef.current = selected;
        creatingRef.current = false;
        applyExternalContent(nextText);
      })
      .catch(() => {
        if (!cachedSkillContent.has(selected)) applyExternalContent("");
      });
    api
      .get<{ files: SkillFileInfo[] }>(`skills/${encodeURIComponent(selected)}/files`)
      .then((result) => {
        cachedSkillFiles.set(selected, result.files);
        setFiles(result.files);
      })
      .catch(() => {
        if (!cachedSkillFiles.has(selected)) setFiles([]);
      });
  }, [hasSelectedSkill, selected]);

  // 删除收口到列表行(右键/悬停「⋯」):按目标行技能名删,不再依赖右侧选中项。
  const removeSkill = async (skillName: string) => {
    if (!skillName) return;
    if (!(await confirmDialog({ title: t("settings:mcp.delete_skill_confirm"), danger: true, action: "delete" }))) return;
    // 防复活:仅当删的是正在编辑的那条才 discard(丢脏编辑+等在飞保存,DELETE 不与迟到 POST 乱序,复审 F1)
    const removingActive = selected === skillName;
    if (removingActive) await autosave.discard();
    await api.delete(`skills/${encodeURIComponent(skillName)}`);
    cachedSkillContent.delete(skillName);
    cachedSkillFiles.delete(skillName);
    if (removingActive) {
      setSelected("");
      loadedNameRef.current = null;
      applyExternalContent("");
    }
    await load();
    await pullSettings(onSettings);
  };
  // 复制技能:后端整棵目录树复制(SKILL.md+随附脚本资料),目录名与 frontmatter name
  // 同步换新(pi 命名规则禁括号,序号后缀用 "-n" 而非 "(n)")。复制的是磁盘上已落盘的
  // 那份——编辑中未保存的改动不带过去,与删除同一语义。
  const copySkillByName = async (skillName: string) => {
    if (!skillName) return;
    // 正在编辑的就是这个技能时,先把在飞编辑落盘再复制,否则复制出旧版(静默丢改动)。
    if (selected === skillName && autosave.isDirty()) await autosave.saveNow();
    const targetName = copySkillDirName(skillName, new Set(skills.map((skill) => skill.name)));
    try {
      await api.post("skills/copy", { name: skillName, targetName });
      await load();
      setSelected(targetName);
      reveal(targetName);
      toast.success(t("settings:mcp.skill_copied", { name: targetName }));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("settings:mcp.skill_copy_failed"));
    }
  };

  const importFromGitHub = async () => {
    if (!githubUrl.trim()) return;
    setImporting(true);
    try {
      const result = await api.post<{ skill: SkillProfile }>(
        "skills/import-github",
        { repoUrl: githubUrl.trim() },
        { timeout: false },
      );
      await load();
      setSelected(result.skill.name);
      loadedNameRef.current = result.skill.name;
      creatingRef.current = false;
      const importedText = result.skill.content ?? "";
      cachedSkillContent.set(result.skill.name, importedText);
      applyExternalContent(importedText);
      autosave.reset();
      reveal(result.skill.name);
      setGithubUrl("");
      setGithubOpen(false);
      toast.success(t("settings:mcp.skill_imported", { name: result.skill.name }));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("settings:mcp.import_failed"));
    } finally {
      setImporting(false);
    }
  };
  // 对齐安卓 commit af9b1f35 的 importSkillFromFile：支持从本地选择
  // .md/.zip 文件并上传到后端解析。ZIP 包内可含多个技能（每个根目录
  // 下放一份 SKILL.md），全部按原子方式导入。
  const importFromFile = async (file: File) => {
    setImportingFile(true);
    try {
      const formData = new FormData();
      formData.append("file", file);
      const res = await fetch(appendWebAuthQuery("/api/skills/import-file"), {
        method: "POST",
        body: formData,
      });
      const data = (await res.json()) as {
        imported?: string[];
        skills?: SkillProfile[];
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || t("settings:mcp.import_failed"));
      await load();
      const first = data.skills?.[0];
      if (first) {
        setSelected(first.name);
        loadedNameRef.current = first.name;
        creatingRef.current = false;
        const importedText = first.content ?? "";
        cachedSkillContent.set(first.name, importedText);
        applyExternalContent(importedText);
        autosave.reset();
        reveal(first.name);
      }
      const names = (data.imported ?? []).join("、");
      toast.success(t("settings:mcp.skill_imported", { name: names || file.name }));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("settings:mcp.import_failed"));
    } finally {
      setImportingFile(false);
    }
  };
  const handleFileInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    void importFromFile(file);
  };
  const createBlank = async () => {
    // 立即落盘（对齐其余全部设置页的 eager save 语义）：新建完立刻出现在左栏并高亮定位。
    const existing = new Set(skills.map((skill) => skill.name));
    const name = existing.has("new-skill") ? copySkillDirName("new-skill", existing) : "new-skill";
    const initialContent = `---\nname: ${name}\ndescription: ${t("settings:mcp.skill_desc_default")}\n---\n\n${t("settings:mcp.skill_body_default")}\n`;
    try {
      await api.post("skills/detail", { name, content: initialContent, createOnly: true });
      await load();
      creatingRef.current = false;
      loadedNameRef.current = name;
      cachedSkillContent.set(name, initialContent);
      setSelected(name);
      applyExternalContent(initialContent);
      setFiles([]);
      autosave.reset();
      reveal(name);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("settings:mcp.import_failed"));
    }
  };

  return (
    <EditorShell
      items={skills as unknown as Array<Record<string, unknown>>}
      loading={!skillsLoaded}
      selectedId={selected}
      flashId={flashId}
      onFlashEnd={() => clearFlash()}
      emptyLabel={t("settings:mcp.empty_skill")}
      onSelect={(next) => {
        void (async () => {
          // 切走前把手上的改动落盘;落盘失败(如重名)就留在原地,不让编辑器和列表对不上。
          if (autosave.isDirty()) {
            try {
              await autosave.saveNow();
            } catch (error) {
              toast.error(error instanceof Error ? error.message : t("settings:mcp.import_failed"));
              return;
            }
          }
          creatingRef.current = false;
          setSelected(next);
        })();
      }}
      titleOf={(item) => textValue(item.name)}
      rowMenuOf={(item) => {
        const name = textValue(item.name);
        if (!name) return undefined;
        return [
          copyRowAction(() => copySkillByName(name)),
          deleteRowAction(() => removeSkill(name)),
        ];
      }}
      renderItem={(item) => {
        const name = textValue(item.name);
        const issues = (item.issues as SkillProfile["issues"]) ?? [];
        const hasError = item.available === false || issues.some((issue) => issue.level === "error");
        return (
          <div className="flex min-w-0 items-center gap-2 text-left">
            <span className="block min-w-0 truncate font-medium">{name}</span>
            {issues.length > 0 ? (
              <TriangleAlert
                className={`size-3.5 shrink-0 ${hasError ? "text-destructive" : "text-warning"}`}
                aria-label={issues.map((issue) => issue.message).join("; ")}
              />
            ) : null}
          </div>
        );
      }}
      createMenu={[
        { key: "blank", label: t("settings:mcp.skill_create_blank"), icon: <FilePlus2 />, onSelect: createBlank },
        { key: "github", label: t("settings:mcp.import_github_menu"), icon: <Github />, onSelect: () => setGithubOpen(true) },
        {
          key: "file",
          label: t("settings:mcp.import_file_menu"),
          icon: importingFile ? <Loader2 className="animate-spin" /> : <Upload />,
          onSelect: () => fileInputRef.current?.click(),
        },
      ]}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".md,.markdown,.zip,application/zip"
        className="hidden"
        onChange={handleFileInputChange}
      />
      {selected ? (
        <div className="@container">
          <SettingsStack>
            <SettingsDetailHeader
              title={selected}
              description={selectedSkill?.description || t("settings:mcp.skill_page_desc")}
            />

            {selectedSkill?.issues?.length ? (
              <Notice tone={selectedSkill.available === false ? "danger" : "warning"} className="block space-y-1">
                <div className="font-medium">{t("settings:mcp.skill_issues_title")}</div>
                {selectedSkill.available === false ? <div>{t("settings:mcp.skill_unavailable_hint")}</div> : null}
                {selectedSkill.issues.map((issue) => (
                  <div
                    key={issue.message}
                    className={cn("font-mono", issue.level === "error" ? "text-[var(--ds-danger)]" : "text-[var(--ds-warning)]")}
                  >
                    {issue.message}
                  </div>
                ))}
              </Notice>
            ) : null}

            <SkillMarkdownField
              seed={contentSeed}
              contentRef={contentRef}
              onMarkDirty={autosave.markDirty}
              description={t("settings:mcp.skill_md_desc")}
            />

            <SettingsAdvancedSection open={advancedOpen} onOpenChange={setAdvancedOpen}>
              <div className="space-y-5 pt-2">
                <SettingsField label={t("settings:mcp.file_list")} description={t("settings:mcp.file_list_desc")}>
                  {files.length === 0 ? (
                    <SettingsEmpty>
                      {t("settings:mcp.no_files")}
                    </SettingsEmpty>
                  ) : (
                    <div className="max-h-48 overflow-auto rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] p-1">
                      {files.map((file) => (
                        <div
                          key={file.path}
                          className="flex items-center justify-between gap-3 rounded-[var(--ds-radius-sm)] px-2 py-1 text-xs hover:bg-[var(--ds-on-surface-active)]"
                        >
                          <span className={cn("truncate font-mono", file.type === "directory" && "font-medium")}>
                            {file.path}
                          </span>
                          <span className="shrink-0 text-[var(--ds-text-secondary)]">
                            {file.type === "directory" ? t("settings:mcp.directory") : `${file.size} B`}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </SettingsField>
              </div>
            </SettingsAdvancedSection>

            <SettingsDetailFooter
              status={<AutosaveStatusRow status={autosave.status} onRetry={() => void autosave.saveNow()} />}
            />
          </SettingsStack>
        </div>
      ) : skillsLoaded ? (
        <SettingsEmpty size="md">
          {t("settings:mcp.skill_empty_detail")}
        </SettingsEmpty>
      ) : null}

      <Dialog open={githubOpen} onOpenChange={(open) => !importing && setGithubOpen(open)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("settings:mcp.import_github")}</DialogTitle>
            <DialogDescription>{t("settings:mcp.import_github_desc")}</DialogDescription>
          </DialogHeader>
          <form
            className="contents"
            onSubmit={(event) => {
              event.preventDefault();
              void importFromGitHub();
            }}
          >
            <Input
              autoFocus
              value={githubUrl}
              onChange={(event) => setGithubUrl(event.target.value)}
              placeholder={t("settings:mcp.github_url_ph")}
              aria-label={t("settings:mcp.import_github")}
            />
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={importing} onClick={() => setGithubOpen(false)}>
                {t("common:confirm_dialog.cancel")}
              </Button>
              <Button type="submit" disabled={importing || !githubUrl.trim()}>
                {importing ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
                {t("settings:mcp.import_btn")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </EditorShell>
  );
}

function parseSkillName(content: string) {
  const match = content.match(/^---[\s\S]*?\nname:\s*([^\n]+)[\s\S]*?\n---/);
  return match?.[1]?.trim().replace(/^"|"$/g, "");
}
