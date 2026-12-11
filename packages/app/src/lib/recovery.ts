import type {
  AgentTool,
  RecoveryItem,
  RecoverySnapshot,
  RecoveryTriageStatus,
} from "../types";
import type { AppLocale } from "../i18n";

const TRIAGE_STORAGE_KEY = "debrief:recovery-triage:v1";
const BANNER_DISMISSED_KEY = "debrief:recovery-banner-dismissed:v1";

interface StoredTriagePayload {
  bootKey: string;
  entries: Record<string, RecoveryTriageStatus>;
}

export type RecoveryTriageMap = Readonly<Record<string, RecoveryTriageStatus>>;

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function isValidExternalSessionId(value: string | null | undefined): value is string {
  if (!value) return false;
  return /^[A-Za-z0-9_][A-Za-z0-9_-]{7,127}$/.test(value);
}

export function buildResumeCli(
  tool: AgentTool,
  externalSessionId: string | null,
): string {
  const safeId = isValidExternalSessionId(externalSessionId)
    ? externalSessionId
    : null;
  switch (tool) {
    case "claude-code":
      return safeId ? `claude --resume ${safeId}` : "claude --continue";
    case "codex":
      return safeId ? `codex resume ${safeId}` : "codex resume --last";
    case "antigravity":
      return safeId ? `agy --conversation ${safeId}` : "agy --continue";
  }
}

export function buildResumeCommand(
  item: Pick<RecoveryItem, "projectPath" | "tool" | "externalSessionId">,
): string {
  return `cd ${shellQuote(item.projectPath)} && ${buildResumeCli(
    item.tool,
    item.externalSessionId,
  )}`;
}

export function formatBeforeBootDuration(
  seconds: number | null,
  locale: AppLocale,
): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) {
    return null;
  }
  const rounded = Math.round(seconds);
  if (rounded < 60) {
    if (locale === "zh-Hant") return `重開機前 ${rounded} 秒`;
    if (locale === "zh-CN") return `重启前 ${rounded} 秒`;
    return `${rounded}s before reboot`;
  }
  const mins = Math.floor(rounded / 60);
  const remSecs = rounded % 60;
  if (mins < 60) {
    if (locale === "zh-Hant") {
      return remSecs > 0 ? `重開機前 ${mins} 分 ${remSecs} 秒` : `重開機前 ${mins} 分鐘`;
    }
    if (locale === "zh-CN") {
      return remSecs > 0 ? `重启前 ${mins} 分 ${remSecs} 秒` : `重启前 ${mins} 分钟`;
    }
    return remSecs > 0 ? `${mins}m ${remSecs}s before reboot` : `${mins}m before reboot`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (locale === "zh-Hant") {
    return remMins > 0 ? `重開機前 ${hours} 小時 ${remMins} 分` : `重開機前 ${hours} 小時`;
  }
  if (locale === "zh-CN") {
    return remMins > 0 ? `重启前 ${hours} 小时 ${remMins} 分` : `重启前 ${hours} 小时`;
  }
  return remMins > 0 ? `${hours}h ${remMins}m before reboot` : `${hours}h before reboot`;
}

export function buildContinuationPrompt(
  item: RecoveryItem,
  locale: AppLocale,
): string {
  const isZhHant = locale === "zh-Hant";
  const isZhHans = locale === "zh-CN";
  const toolLabel =
    item.tool === "claude-code"
      ? "Claude Code"
      : item.tool === "codex"
        ? "Codex"
        : "Antigravity CLI";
  const timing = formatBeforeBootDuration(item.secondsBeforeBoot, locale);
  const openItemsBlock = item.openItems.length
    ? item.openItems.map((entry) => `- ${entry}`).join("\n")
    : null;
  const nextStepsBlock = item.nextSteps.length
    ? item.nextSteps.map((entry) => `- ${entry}`).join("\n")
    : null;

  if (isZhHant) {
    const lines = [
      `我的 Mac 稍早意外重開機／中斷，這份在 ${toolLabel} 的任務可能中途停止，請先幫我接手恢復並完成剩餘工作。`,
      "",
      `- 專案：${item.projectName}`,
      `- 目錄：${item.projectPath}`,
      `- 分支：${item.gitBranch ?? "（未記錄）"}`,
      `- 原對話 ID：${item.externalSessionId ?? `session-${item.sessionId}`}`,
      ...(timing ? [`- 中斷時間點：${timing}`] : []),
    ];
    if (item.lastUserPrompt) {
      lines.push("", "## 中斷前最後一次需求", item.lastUserPrompt);
    }
    if (item.stateSummary) {
      lines.push("", "## 中斷前最後進度", item.stateSummary);
    }
    if (openItemsBlock) {
      lines.push("", "## 未完成項目", openItemsBlock);
    }
    if (nextStepsBlock) {
      lines.push("", "## 原建議下一步", nextStepsBlock);
    }
    lines.push(
      "",
      "請先檢查目前目錄的 git status、最近修改檔案與未完成產出，快速回報哪些部分已完成、哪些被中斷，接著直接把未完成的任務做完並驗證。",
    );
    return lines.join("\n");
  }

  if (isZhHans) {
    const lines = [
      `我的 Mac 稍早意外重启／中断，这份在 ${toolLabel} 的任务可能中途停止，请先帮我接手恢复并完成剩余工作。`,
      "",
      `- 项目：${item.projectName}`,
      `- 目录：${item.projectPath}`,
      `- 分支：${item.gitBranch ?? "（未记录）"}`,
      `- 原对话 ID：${item.externalSessionId ?? `session-${item.sessionId}`}`,
      ...(timing ? [`- 中断时间点：${timing}`] : []),
    ];
    if (item.lastUserPrompt) {
      lines.push("", "## 中断前最后一次需求", item.lastUserPrompt);
    }
    if (item.stateSummary) {
      lines.push("", "## 中断前最后进度", item.stateSummary);
    }
    if (openItemsBlock) {
      lines.push("", "## 未完成项目", openItemsBlock);
    }
    if (nextStepsBlock) {
      lines.push("", "## 原建议下一步", nextStepsBlock);
    }
    lines.push(
      "",
      "请先检查当前目录的 git status、最近修改文件与未完成产出，快速回报哪些部分已完成、哪些被中断，接着直接把未完成的任务做完并验证。",
    );
    return lines.join("\n");
  }

  const lines = [
    `My Mac rebooted / interrupted this ${toolLabel} task mid-run. Please help me recover context and finish any remaining work.`,
    "",
    `- Project: ${item.projectName}`,
    `- Directory: ${item.projectPath}`,
    `- Branch: ${item.gitBranch ?? "Unknown"}`,
    `- Previous session ID: ${item.externalSessionId ?? `session-${item.sessionId}`}`,
    ...(timing ? [`- Interruption timing: ${timing}`] : []),
  ];
  if (item.lastUserPrompt) {
    lines.push("", "## Last prompt before interruption", item.lastUserPrompt);
  }
  if (item.stateSummary) {
    lines.push("", "## Last observed progress", item.stateSummary);
  }
  if (openItemsBlock) {
    lines.push("", "## Open items", openItemsBlock);
  }
  if (nextStepsBlock) {
    lines.push("", "## Suggested next steps", nextStepsBlock);
  }
  lines.push(
    "",
    "First inspect git status, modified files, and existing outputs in this workspace to verify what already finished before the interruption, then complete and verify the remaining work.",
  );
  return lines.join("\n");
}

export function buildBatchRecoveryMarkdown(
  items: readonly RecoveryItem[],
  bootTimeIso: string | null,
  locale: AppLocale,
): string {
  const header =
    locale === "zh-Hant"
      ? `# 中斷 Agent 批量救援清單（共 ${items.length} 項）`
      : locale === "zh-CN"
        ? `# 中断 Agent 批量救援清单（共 ${items.length} 项）`
        : `# Interrupted Agents Batch Recovery Plan (${items.length} items)`;
  const bootLine = bootTimeIso
    ? locale === "zh-Hant"
      ? `上次開機時間：${bootTimeIso}`
      : locale === "zh-CN"
        ? `上次开机时间：${bootTimeIso}`
        : `Last Mac boot: ${bootTimeIso}`
    : null;

  const blocks = items.map((item, idx) => {
    const timing = formatBeforeBootDuration(item.secondsBeforeBoot, locale);
    const cmd = buildResumeCommand(item);
    const goal = item.lastUserPrompt ?? item.stateSummary ?? "—";
    return [
      `- [ ] **${idx + 1}. ${item.projectName}** (\`${item.tool}\`${item.gitBranch ? ` · \`${item.gitBranch}\`` : ""}${timing ? ` · ${timing}` : ""})`,
      `  - ${locale === "zh-Hant" ? "最後任務" : locale === "zh-CN" ? "最后任务" : "Last task"}: ${goal}`,
      `  - \`${cmd}\``,
    ].join("\n");
  });

  return [header, ...(bootLine ? [bootLine] : []), "", ...blocks].join("\n");
}

export function isActionableInterruptedItem(item: RecoveryItem): boolean {
  return item.signal === "pre-reboot" || item.signal === "in-flight";
}

export function recoveryBootKey(bootTimeEpochSeconds: number | null): string {
  return bootTimeEpochSeconds !== null ? String(bootTimeEpochSeconds) : "no-boot";
}

export function readRecoveryTriage(
  storage: Storage,
  bootTimeEpochSeconds: number | null,
): RecoveryTriageMap {
  const expectedKey = recoveryBootKey(bootTimeEpochSeconds);
  try {
    const raw = storage.getItem(TRIAGE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Partial<StoredTriagePayload>;
    if (parsed.bootKey !== expectedKey || !parsed.entries) {
      return {};
    }
    const clean: Record<string, RecoveryTriageStatus> = {};
    for (const [k, v] of Object.entries(parsed.entries)) {
      if (v === "resumed" || v === "dismissed") {
        clean[k] = v;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export function writeRecoveryTriage(
  storage: Storage,
  bootTimeEpochSeconds: number | null,
  entries: RecoveryTriageMap,
): void {
  const payload: StoredTriagePayload = {
    bootKey: recoveryBootKey(bootTimeEpochSeconds),
    entries: { ...entries },
  };
  try {
    storage.setItem(TRIAGE_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota / private-mode write errors
  }
}

export function isRebootBannerDismissed(
  storage: Storage,
  bootTimeEpochSeconds: number | null,
): boolean {
  if (bootTimeEpochSeconds === null) return false;
  try {
    return storage.getItem(BANNER_DISMISSED_KEY) === String(bootTimeEpochSeconds);
  } catch {
    return false;
  }
}

export function dismissRebootBanner(
  storage: Storage,
  bootTimeEpochSeconds: number | null,
): void {
  if (bootTimeEpochSeconds === null) return;
  try {
    storage.setItem(BANNER_DISMISSED_KEY, String(bootTimeEpochSeconds));
  } catch {
    // Ignore storage errors
  }
}

export function countPendingRecoveryItems(
  snapshot: RecoverySnapshot | null,
  triage: RecoveryTriageMap,
): { pending: number; preRebootPending: number; restarted: number; resolved: number } {
  if (!snapshot) {
    return { pending: 0, preRebootPending: 0, restarted: 0, resolved: 0 };
  }
  let pending = 0;
  let preRebootPending = 0;
  let restarted = 0;
  let resolved = 0;

  for (const item of snapshot.items) {
    const status = triage[String(item.sessionId)];
    if (status === "resumed" || status === "dismissed") {
      resolved += 1;
      continue;
    }
    if (item.signal === "restarted") {
      restarted += 1;
      continue;
    }
    if (isActionableInterruptedItem(item)) {
      pending += 1;
      if (item.signal === "pre-reboot") {
        preRebootPending += 1;
      }
    }
  }
  return { pending, preRebootPending, restarted, resolved };
}
