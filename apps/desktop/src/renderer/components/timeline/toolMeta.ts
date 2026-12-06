import type { ToolStep, ToolTiming } from './types';

export type ToolCategory = 'read' | 'search' | 'shell' | 'edit' | 'swarm_mcp' | 'other';

export const SWARM_TOOL_LABELS: Record<string, string> = {
  propose_staffing: '提出招聘计划', assign: '派活', board_read: '查看看板', board_post: '发消息',
  handoff: '转交', submit_for_review: '提交审查', review_verdict: '审查结论', report_done: '汇报完成',
  start_brainstorm: '发起头脑风暴', submit_brainstorm: '提交头脑风暴方案', set_task_contract: '更新任务约定',
  draft_field_record: '起草实测记录', ask_user: '向你提问', request_staff: '申请增援', dispute: '提出异议',
  accept_and_merge: '验收合入', dismiss: '解雇', switch_model: '切换模型', seat_context: '查看成员状态',
  check_resources: '探测额度与资源', sync_worktree: '同步工作树', arbitrate_review: '仲裁审查',
  experience_get: '查阅经验', experience_search: '搜索经验', experience_record: '记录经验', experience_promote: '推广经验',
  pending_decisions: '查看待决事项', resolve_decision: '处理决策', prepare_delivery_check: '准备交付检查',
  run_review_check: '复跑审查检查', rename_seat: '岗位改名', retry_seat: '重试岗位', resume_collaboration: '恢复协作',
  submit_field_records: '提交实测记录', revoke_field_records: '撤销实测记录', propose_profile_update: '更新模型画像', talent_profile_get: '查阅模型简历',
};

/** 后端自带、名字不直观的工具（Antigravity 的标题统一写成「Run <name>」）。 */
const BACKEND_TOOL_LABELS: Record<string, string> = { update_steps: '更新计划', manage_task: '管理后台任务', ToolSearch: '加载工具' };

const EVENT_BACKED_SWARM_TOOLS = new Set([
  'assign', 'handoff', 'submit_for_review', 'review_verdict', 'board_post',
  'propose_staffing', 'ask_user', 'dispute', 'request_staff', 'start_brainstorm', 'draft_field_record',
  'prepare_delivery_check', 'run_review_check', 'experience_record', 'arbitrate_review',
  'submit_field_records', 'propose_profile_update',
]);

export function isEventBackedSwarmStep(step: { kind: string; name?: string; status?: string }): boolean {
  if (step.kind !== 'tool' || !step.name || step.status !== 'completed') return false;
  const key = matchSwarmToolKey(step.name);
  return key !== null && EVENT_BACKED_SWARM_TOOLS.has(key);
}

export interface ExtractedEditDiff {
  filePath: string; shortName: string; mode: 'pair' | 'patch';
  oldStr?: string; newStr?: string; unifiedDiff?: string;
  additions: number; deletions: number; editCount: number; isNewFile?: boolean;
}

export interface ExtractedShellInfo {
  command: string; tailPreview: string; totalLines: number; shownLines: number; truncated: boolean; exitCode: number | null;
}

export interface ReadSearchSummary { verb: string; target: string; detail?: string; fullTarget?: string; }
export interface SwarmMcpSummary { actionKey: string; label: string; detail?: string; }

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const getStr = (rec: Record<string, unknown>, keys: string[]): string | null => {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
};

const getNum = (rec: Record<string, unknown>, keys: string[]): number | null => {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
};

export function basenameOf(pathStr: string): string {
  const cleaned = pathStr.replace(/\/+$/, '');
  return cleaned.split('/').pop() || cleaned;
}

export function matchSwarmToolKey(name: string): string | null {
  const m =
    name.match(/(?:^|__)swarm__([a-z_]+)$/i) ??
    name.match(/^mcp_swarm_([a-z_]+)$/i) ??
    name.match(/^swarm\.([a-z_]+)$/i) ??
    name.match(/^([a-z_]+)$/i);
  const key = m?.[1]?.toLowerCase();
  return key && SWARM_TOOL_LABELS[key] ? key : null;
}

export function humanizeToolName(name: string, title: string): { label: string; isInternalSwarm: boolean } {
  const swarmKey = matchSwarmToolKey(name);
  if (swarmKey) return { label: SWARM_TOOL_LABELS[swarmKey]!, isInternalSwarm: true };
  if (BACKEND_TOOL_LABELS[name]) return { label: BACKEND_TOOL_LABELS[name]!, isInternalSwarm: false };
  return { label: title === `Run ${name}` ? name : title || name, isInternalSwarm: false };
}

function countPairDiffLines(oldStr: string, newStr: string) {
  const oldLines = oldStr ? oldStr.split('\n') : [];
  const newLines = newStr ? newStr.split('\n') : [];
  const counts = new Map<string, number>();
  for (const l of oldLines) counts.set(l, (counts.get(l) ?? 0) + 1);
  let shared = 0;
  for (const l of newLines) {
    const c = counts.get(l) ?? 0;
    if (c > 0) { shared++; counts.set(l, c - 1); }
  }
  return { additions: Math.max(0, newLines.length - shared), deletions: Math.max(0, oldLines.length - shared) };
}

function countUnifiedDiffLines(unifiedDiff: string) {
  let additions = 0, deletions = 0;
  for (const l of unifiedDiff.split('\n')) {
    if (l.startsWith('+++') || l.startsWith('---') || l.startsWith('@@') || l.startsWith('diff --git')) continue;
    if (l.startsWith('+')) additions++;
    else if (l.startsWith('-')) deletions++;
  }
  return { additions, deletions };
}

function makePairDiff(filePath: string, oldStr: string, newStr: string, extra?: Partial<ExtractedEditDiff>): ExtractedEditDiff {
  const stats = countPairDiffLines(oldStr, newStr);
  return { filePath, shortName: basenameOf(filePath), mode: 'pair', oldStr, newStr, ...stats, editCount: 1, ...extra };
}

/** Codex 的 apply_patch：[{ path, kind: { type: add|update|delete }, diff }]，add 的 diff 是整个新文件内容。 */
function extractPatchListDiff(list: unknown[]): ExtractedEditDiff | null {
  const files = list.map(asRecord).filter((f): f is Record<string, unknown> => Boolean(f && typeof f.path === 'string'));
  if (files.length === 0 || files.length !== list.length) return null;
  let additions = 0, deletions = 0;
  const parts: string[] = [];
  for (const f of files) {
    const diff = typeof f.diff === 'string' ? f.diff : '';
    const type = asRecord(f.kind)?.type;
    if (type === 'add') {
      const lines = diff.replace(/\n$/, '').split('\n');
      additions += diff ? lines.length : 0;
      parts.push(`--- /dev/null\n+++ ${f.path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}`);
    } else {
      const c = countUnifiedDiffLines(diff);
      additions += c.additions; deletions += c.deletions;
      parts.push(`--- ${f.path}\n+++ ${f.path}\n${diff}`);
    }
  }
  const first = files[0]!.path as string;
  const single = files.length === 1;
  return {
    filePath: first, shortName: single ? basenameOf(first) : `${basenameOf(first)} 等 ${files.length} 个文件`,
    mode: 'patch', unifiedDiff: parts.join('\n'), additions, deletions, editCount: files.length,
    isNewFile: single && asRecord(files[0]!.kind)?.type === 'add',
  };
}

export function extractEditDiff(tool: ToolStep): ExtractedEditDiff | null {
  if (Array.isArray(tool.input) && (tool.toolKind === 'edit' || /patch|edit/i.test(tool.name))) return extractPatchListDiff(tool.input);
  const inp = asRecord(tool.input);
  if (!inp) {
    if (
      typeof tool.input === 'string' &&
      (tool.toolKind === 'edit' || /patch|diff|edit/i.test(tool.name)) &&
      (tool.input.includes('@@') || tool.input.includes('+++ ') || tool.input.includes('*** Begin Patch'))
    ) {
      const filePath = tool.title || 'patch.diff';
      return { filePath, shortName: basenameOf(filePath), mode: 'patch', unifiedDiff: tool.input, ...countUnifiedDiffLines(tool.input), editCount: 1 };
    }
    return null;
  }

  const filePath = getStr(inp, ['file_path', 'path', 'Path', 'filePath', 'target_file', 'TargetFile']) ?? tool.title ?? 'file.txt';
  const rawBatch = Array.isArray(inp.Edits) ? inp.Edits : Array.isArray(inp.edits) ? inp.edits : null;
  if (rawBatch?.length) {
    const pairs: { oldStr: string; newStr: string }[] = [];
    for (const item of rawBatch) {
      const r = asRecord(item);
      if (!r) continue;
      if (typeof r.Target === 'string' && typeof r.Replacement === 'string') pairs.push({ oldStr: r.Target, newStr: r.Replacement });
      else if (typeof r.old_string === 'string' && typeof r.new_string === 'string') pairs.push({ oldStr: r.old_string, newStr: r.new_string });
    }
    if (pairs.length === 1) return makePairDiff(filePath, pairs[0]!.oldStr, pairs[0]!.newStr);
    if (pairs.length > 1) {
      let additions = 0, deletions = 0;
      const hunks = [`diff --git a/${filePath} b/${filePath}`, `--- a/${filePath}`, `+++ b/${filePath}`];
      pairs.forEach((p, idx) => {
        const oL = p.oldStr ? p.oldStr.split('\n') : [];
        const nL = p.newStr ? p.newStr.split('\n') : [];
        const s = countPairDiffLines(p.oldStr, p.newStr);
        additions += s.additions; deletions += s.deletions;
        hunks.push(`@@ -1,${oL.length} +1,${nL.length} @@ edit ${idx + 1}/${pairs.length}`, ...oL.map((l) => `-${l}`), ...nL.map((l) => `+${l}`));
      });
      return { filePath, shortName: basenameOf(filePath), mode: 'patch', unifiedDiff: hunks.join('\n'), additions, deletions, editCount: pairs.length };
    }
  }

  if (typeof inp.old_string === 'string' && typeof inp.new_string === 'string') return makePairDiff(filePath, inp.old_string, inp.new_string);
  if (typeof inp.Target === 'string' && typeof inp.Replacement === 'string') return makePairDiff(filePath, inp.Target, inp.Replacement);

  const patchText = getStr(inp, ['unifiedDiff', 'unified_diff', 'patch', 'diff']);
  if (patchText) {
    return { filePath, shortName: basenameOf(filePath), mode: 'patch', unifiedDiff: patchText, ...countUnifiedDiffLines(patchText), editCount: 1 };
  }

  const writeContent = typeof inp.content === 'string' ? inp.content : typeof inp.Content === 'string' ? inp.Content : null;
  if (writeContent !== null && (tool.toolKind === 'edit' || /^(write|create)/i.test(tool.name))) {
    return {
      filePath, shortName: basenameOf(filePath), mode: 'pair', oldStr: '', newStr: writeContent.slice(0, 6000),
      additions: writeContent ? writeContent.split('\n').length : 0, deletions: 0, editCount: 1, isNewFile: true,
    };
  }
  return null;
}

const SHELL_WRAPPER = /^\s*(?:\S*\/)?(?:zsh|bash|sh)\s+-(?:lc|cl|c)\s+/;

/** 按 POSIX shell 规则读取一个完整参数（可由多段单引号、双引号和裸字符拼成）；后面还有别的参数时返回 null。 */
function readShellWord(src: string): string | null {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) return null;
      out += src.slice(i + 1, end);
      i = end + 1;
    } else if (ch === '"') {
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\' && i + 1 < src.length && '"\\$`\n'.includes(src[i + 1]!)) {
          if (src[i + 1] !== '\n') out += src[i + 1];
          i += 2;
        } else out += src[i++];
      }
      if (i >= src.length) return null;
      i++;
    } else if (ch === '\\' && i + 1 < src.length) {
      out += src[i + 1];
      i += 2;
    } else if (/\s/.test(ch)) {
      return src.slice(i).trim() ? null : out;
    } else out += src[i++];
  }
  return out;
}

/** 去掉 Codex 这类后端包在命令外面的 `/bin/zsh -lc '…'`，只留真正执行的命令。 */
const LEADING_CD = /^cd\s+(?:"[^"]*"|'[^']*'|(?:\\.|[^\s;&|\\])+)\s*(?:&&|;)\s*/;

/**
 * 去掉 Codex 这类后端包在命令外面的 `/bin/zsh -lc '…'`，以及开头切到工作目录的 `cd <路径> &&`，
 * 只留真正执行的命令。
 */
export function unwrapShellCommand(command: string): string {
  const m = SHELL_WRAPPER.exec(command);
  const inner = m ? readShellWord(command.slice(m[0].length))?.trim() : command.trim();
  if (!inner) return command;
  const rest = inner.replace(LEADING_CD, '');
  return rest.trim() ? rest : inner;
}

export function extractRawShellCommand(tool: ToolStep): string | null {
  if (tool.toolKind !== 'execute' && !/bash|shell|command|exec|terminal/i.test(tool.name)) return null;
  const inp = asRecord(tool.input);
  return (inp && getStr(inp, ['command', 'CommandLine', 'cmd', 'script'])) || tool.title || null;
}

export function extractShellCommand(tool: ToolStep): string | null {
  if (tool.toolKind !== 'execute' && !/bash|shell|command|exec|terminal/i.test(tool.name)) return null;
  const inp = asRecord(tool.input);
  const raw = (inp && getStr(inp, ['command', 'CommandLine', 'cmd', 'script'])) || tool.title || null;
  return raw ? unwrapShellCommand(raw) : null;
}

export function extractShellInfo(tool: ToolStep, maxLines = 8): ExtractedShellInfo | null {
  const command = extractShellCommand(tool);
  if (!command) return null;
  const raw = tool.output ?? '';
  const cleaned = raw.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  const lines = cleaned ? cleaned.split('\n') : [];
  const truncated = lines.length > maxLines;
  const tailLines = truncated ? lines.slice(-maxLines) : lines;
  const exitMatch = `${raw}\n${tool.error ?? ''}`.match(/exit(?:ed with)? code[:=\s]+(\d+)/i);
  return {
    command, tailPreview: tailLines.join('\n'), totalLines: lines.length, shownLines: tailLines.length,
    truncated, exitCode: exitMatch ? Number(exitMatch[1]) : null,
  };
}

export function classifyTool(tool: ToolStep): ToolCategory {
  if (matchSwarmToolKey(tool.name)) return 'swarm_mcp';
  if (extractShellCommand(tool)) return 'shell';
  if (extractEditDiff(tool) || tool.toolKind === 'edit' || tool.toolKind === 'delete' || tool.toolKind === 'move') return 'edit';
  if (tool.toolKind === 'search' || /^(grep|glob|search|find|rg|ripgrep|list_dir|ls)/i.test(tool.name)) return 'search';
  if (tool.toolKind === 'read' || tool.toolKind === 'fetch' || /^(read|view|cat|open|fetch|web_fetch)/i.test(tool.name)) return 'read';
  return 'other';
}

export const isReadLikeTool = (tool: ToolStep): boolean => {
  const cat = classifyTool(tool);
  return cat === 'read' || cat === 'search';
};

export function extractReadSearchSummary(tool: ToolStep): ReadSearchSummary {
  const cat = classifyTool(tool);
  const inp = asRecord(tool.input);
  if (cat === 'search') {
    const query = inp ? getStr(inp, ['pattern', 'query', 'Query', 'regex', 'glob', 'search']) : null;
    const scope = inp ? getStr(inp, ['path', 'Path', 'dir', 'directory', 'SearchPath']) : null;
    const outLines = tool.output ? tool.output.trim().split('\n').filter((l) => l.trim()) : [];
    const parts: string[] = [];
    if (scope) parts.push(basenameOf(scope));
    if (outLines.length > 0 && tool.status === 'completed') {
      parts.push(/glob|find|ls|list/i.test(tool.name) ? `${outLines.length} 个文件` : `${outLines.length} 条结果`);
    }
    const detail = parts.length ? parts.join(' · ') : undefined;
    return query
      ? { verb: /glob|find/i.test(tool.name) ? '查找' : '搜索', target: query, detail, fullTarget: scope ? `${query} (${scope})` : query }
      : { verb: '', target: tool.title || tool.name, detail };
  }

  const filePath = inp ? getStr(inp, ['file_path', 'path', 'Path', 'filePath', 'url', 'uri']) : null;
  if (!filePath) return { verb: '', target: tool.title || tool.name };
  const isUrl = /^https?:\/\//i.test(filePath);
  const start = inp ? getNum(inp, ['StartLine', 'start_line', 'offset', 'startLine']) : null;
  const end = inp ? getNum(inp, ['EndLine', 'end_line', 'endLine']) : null;
  const limit = inp ? getNum(inp, ['limit']) : null;
  const parts: string[] = [];
  if (start !== null && end !== null) parts.push(`L${start}-${end}`);
  else if (start !== null && limit !== null) parts.push(`L${start}-${start + limit - 1}`);
  else if (start !== null) parts.push(`L${start}+`);
  if (tool.output && tool.status === 'completed') {
    const lineCount = tool.output.replace(/\n+$/, '').split('\n').length;
    if (lineCount > 0) parts.push(`${lineCount} 行`);
  }
  return {
    verb: isUrl ? '获取' : '读取',
    target: isUrl ? filePath.replace(/^https?:\/\//i, '').slice(0, 56) : basenameOf(filePath),
    detail: parts.length ? parts.join(' · ') : undefined,
    fullTarget: filePath,
  };
}

export function extractSwarmMcpSummary(tool: ToolStep): SwarmMcpSummary {
  const actionKey = matchSwarmToolKey(tool.name) ?? tool.name;
  const label = SWARM_TOOL_LABELS[actionKey] ?? (tool.title || tool.name);
  const inp = asRecord(tool.input);
  if (!inp) return { actionKey, label };
  if (actionKey === 'propose_staffing') {
    const rows = Array.isArray(inp.rows) ? inp.rows : [];
    return { actionKey, label, detail: rows.length > 0 ? `${rows.length} 个职位` : undefined };
  }
  if (actionKey === 'assign' || actionKey === 'handoff' || actionKey === 'dismiss' || actionKey === 'switch_model') {
    const t = getStr(inp, ['to', 'handle', 'seat', 'seatHandle', 'recipient']);
    if (t) return { actionKey, label, detail: `→ ${t.startsWith('@') ? t : `@${t}`}` };
  }
  if (actionKey === 'board_post' && Array.isArray(inp.to) && inp.to.length > 0) {
    const targets = inp.to.slice(0, 3).map((x) => { const s = String(x); return s.startsWith('@') ? s : `@${s}`; }).join('、');
    return { actionKey, label, detail: `→ ${targets}` };
  }
  if (actionKey === 'review_verdict') {
    const v = getStr(inp, ['verdict']);
    if (v === 'approve') return { actionKey, label, detail: '批准通过' };
    if (v === 'changes_requested') return { actionKey, label, detail: '需修改' };
  }
  if (actionKey === 'ask_user') {
    const q = getStr(inp, ['question']);
    if (q) return { actionKey, label, detail: q.length > 42 ? `${q.slice(0, 42)}…` : q };
  }
  const summary = getStr(inp, ['summary', 'title', 'topic', 'toolSummary']);
  return summary ? { actionKey, label, detail: summary.length > 48 ? `${summary.slice(0, 48)}…` : summary } : { actionKey, label };
}

/** 工具报错里给人看的那一句：内核工具的 JSON 错误取 error 字段，去掉标签和后端附加的长提示。 */
export function summarizeToolError(error: string): string {
  let text = error.replace(/<\/?tool_use_error>/g, '').trim();
  const json = /^\{.*?\}(?=\s|$)/s.exec(text);
  if (json) {
    try {
      const msg = (JSON.parse(json[0]) as { error?: unknown; message?: unknown });
      const picked = typeof msg.error === 'string' ? msg.error : typeof msg.message === 'string' ? msg.message : null;
      if (picked) text = picked;
    } catch { /* not JSON: keep the text */ }
  }
  const first = text.split('\n')[0]!.trim();
  return first.length > 80 ? `${first.slice(0, 80)}…` : first;
}

export function extractOtherToolPreview(tool: ToolStep): string | undefined {
  const inp = asRecord(tool.input);
  const p = inp ? getStr(inp, ['summary', 'query', 'path', 'file_path', 'url', 'title', 'name', 'target']) : null;
  return p ? (p.length > 52 ? `${p.slice(0, 52)}…` : p) : undefined;
}

export function resolveToolTiming(tool: ToolStep, fallback?: ToolTiming): ToolTiming | undefined {
  const startedAt = typeof tool.startedAt === 'number' && Number.isFinite(tool.startedAt) ? tool.startedAt : fallback?.startedAt;
  const completedAt = typeof tool.endedAt === 'number' && Number.isFinite(tool.endedAt) ? tool.endedAt : fallback?.completedAt;
  return typeof startedAt === 'number' ? { startedAt, completedAt } : undefined;
}

export function formatToolDuration(timing?: ToolTiming): string | null {
  if (!timing || typeof timing.startedAt !== 'number' || typeof timing.completedAt !== 'number') return null;
  const ms = Math.max(0, timing.completedAt - timing.startedAt);
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  return sec < 60 ? `${sec.toFixed(sec < 10 ? 1 : 0)}s` : `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
}

export const hasInspectableDetail = (tool: ToolStep): boolean =>
  tool.input !== undefined || Boolean(tool.output) || Boolean(tool.error);
