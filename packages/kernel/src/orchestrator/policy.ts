import path from 'node:path';
import type { ApprovalKind, ApprovalRequest, PermissionProfile, SeatCharter, SeatRole } from '@swarmide/shared';
import type { ApprovalRaw } from '../adapters/approval-raw';
import {
  displayPattern,
  matchesAllowlistSegment,
  parseShellLine,
  readOnlySegmentReason,
  sessionPatternFor,
  unwrapShell,
  type ShellSegment,
} from './shell-safety';

export { unwrapShell } from './shell-safety';

export interface PolicyInput {
  permission: PermissionProfile;
  charter: SeatCharter;
  seatRole?: SeatRole;
  writableRoot: string | null;
  cwd: string | null;
  forceReadOnly?: boolean;
  /** The lead seat itself runs at `full_access`: skip every confirmation, hard gates included. */
  unattendedLead?: boolean;
  raw: ApprovalRaw | null;
  command: string | null;
  paths: string[];
  projectScript?: (seg: ShellSegment) => boolean;
}

/** Why an `ask` reached the kernel: members turn every category except `hard_gate` into a denial they may request. */
type AskCategory = 'hard_gate' | 'network' | 'sandbox_escape' | 'confirm';
export interface PolicyDecision {
  action: 'approve' | 'deny' | 'ask';
  hardGate: boolean;
  kind: ApprovalKind;
  reason: string;
  category?: AskCategory;
}
export interface SessionApprovalInfo {
  sessionPattern: string | null;
  sessionPatterns: string[];
  sessionDisabledReason: string | null;
}

export const NON_COMMAND_SESSION_REASON = '非命令类审批（文件改动、权限申请等）无法按任务记住，只能单次放行';
const SANDBOX_ESCAPE_REASON = '沙箱外执行：该命令在沙箱内被拦下，模型要求不受沙箱限制地重试，每次都必须单独确认';

const SECRET_PATH =
  /(^|\/)(\.env(\.[\w-]+)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_rsa[^/]*|id_ed25519[^/]*|id_ecdsa[^/]*|credentials(\.json)?|[^/]*\.pem|[^/]*\.p12|[^/]*\.key|auth\.json|\.credentials\.json)$|(^|\/)\.(ssh|aws|gnupg|kube|docker)\//i;
const SAFE_ENV_TEMPLATE = /(^|\/)\.env\.(example|sample|template|dist)$/i;
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=.*/;
const GIT_ARG_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--exec-path']);
const NET_BINS = new Set(['scp', 'sftp', 'ftp', 'nc', 'ncat', 'netcat', 'ssh', 'telnet']);

export const isSecretPath = (p: string) => SECRET_PATH.test(p) && !SAFE_ENV_TEMPLATE.test(p);

const segments = (cmd: string): string[][] =>
  cmd
    .split(/(?:&&|\|\||&|;|\||\n|`|\$\()/)
    .map(
      (s) =>
        s
          .trim()
          .match(/"[^"]*"|'[^']*'|\S+/g)
          ?.map((t) => t.replace(/^["']|["']$/g, '')) ?? [],
    )
    .filter((t) => t.length > 0);

function stripPrefixes(seg: string[]): string[] {
  let i = 0;
  while (i < seg.length) {
    const cur = seg[i]!;
    if (ENV_ASSIGN.test(cur)) {
      i++;
      continue;
    }
    const base = path.basename(cur);
    if (base === 'env' || base === 'sudo') {
      const pair = base === 'env' ? new Set(['-u', '-C', '-S']) : new Set(['-u', '-g', '-C']);
      i++;
      while (i < seg.length) {
        if (pair.has(seg[i]!)) i += 2;
        else if (seg[i]!.startsWith('-') || (base === 'env' && ENV_ASSIGN.test(seg[i]!))) i++;
        else break;
      }
      continue;
    }
    if (base === 'command' || base === 'nohup' || base === 'time' || base === 'exec') {
      i++;
      while (i < seg.length && seg[i]!.startsWith('-')) i++;
      continue;
    }
    break;
  }
  return seg.slice(i);
}

function gitSubcommand(rest: string[]): string | null {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === '--') return rest[i + 1] ?? null;
    if (GIT_ARG_FLAGS.has(a)) {
      i++;
      continue;
    }
    if (!a.startsWith('-')) return a;
  }
  return null;
}

function outside(p: string, root: string | null, cwd: string | null): boolean {
  if (!root || p.startsWith('~')) return true;
  const rel = path.relative(path.resolve(root), path.resolve(cwd ?? root, p));
  return rel.startsWith('..') || path.isAbsolute(rel);
}

export function isGitCommitCommand(command: string): boolean {
  return segments(unwrapShell(command)).some((raw) => {
    const s = stripPrefixes(raw);
    return s.length > 0 && path.basename(s[0]!) === 'git' && gitSubcommand(s.slice(1)) === 'commit';
  });
}

/** A sandbox network request (Claude `SandboxNetworkAccess`, Codex network escalation): denied but requestable. */
function networkRequestReason(raw: ApprovalRaw | null, command: string | null = null): string | null {
  if (raw?.networkHost !== undefined) return `沙箱请求联网：${raw.networkHost || '未知主机'}`;
  if (raw?.kind === 'permission_escalation' && raw.input && typeof raw.input === 'object') {
    const perms = (raw.input as { permissions?: { network?: { enabled?: boolean } | null } }).permissions;
    if (perms?.network?.enabled) return '网络权限提升';
  }
  if (
    raw?.tool === 'Bash' &&
    command &&
    segments(unwrapShell(command)).some((part) => {
      const [bin, subcommand] = stripPrefixes(part);
      const program = path.basename(bin ?? '');
      return (
        ['curl', 'wget'].includes(program) ||
        (program === 'git' && ['fetch', 'pull', 'clone', 'ls-remote'].includes(subcommand ?? '')) ||
        (program === 'npm' && ['install', 'ci', 'view', 'exec'].includes(subcommand ?? ''))
      );
    })
  )
    return 'Bash 命令请求联网';
  return null;
}

export function hardGateReason(input: Pick<PolicyInput, 'command' | 'paths' | 'writableRoot' | 'cwd' | 'raw'>): string | null {
  const kind = input.raw?.kind ?? (input.command ? 'command' : input.paths.length ? 'file_change' : 'other');
  for (const p of input.paths) if (isSecretPath(p)) return `涉及密钥/凭证文件：${p}`;
  if (kind === 'file_change') {
    for (const p of input.paths) if (outside(p, input.writableRoot, input.cwd)) return `写入工作树之外：${p}`;
  }
  if (kind === 'permission_escalation' && input.raw?.input && typeof input.raw.input === 'object') {
    const perms = (
      input.raw.input as { permissions?: { network?: { enabled?: boolean } | null; fileSystem?: { write?: string[] | null } | null } }
    ).permissions;
    for (const wp of perms?.fileSystem?.write ?? []) {
      if (isSecretPath(wp)) return `涉及密钥/凭证文件：${wp}`;
      if (outside(wp, input.writableRoot, input.cwd)) return `申请写入工作树之外：${wp}`;
    }
  }
  if (!input.command) return null;
  for (const rawSeg of segments(unwrapShell(input.command))) {
    const seg = stripPrefixes(rawSeg);
    if (!seg.length) continue;
    const [c0, ...rest] = seg,
      bin = path.basename(c0 ?? '');
    if (bin === 'git' && gitSubcommand(rest) === 'push') return '`git push`（推送到远端）';
    if (bin === 'rm') {
      const flags = rest.filter((a) => a.startsWith('-')).join(' ');
      if (/(^|\s)-[a-zA-Z]*[rR]|--recursive/.test(flags) && /(^|\s)-[a-zA-Z]*f|--force/.test(flags)) return '`rm -rf` 递归强制删除';
      for (const t of rest.filter((a) => !a.startsWith('-')))
        if (outside(t, input.writableRoot, input.cwd)) return `删除工作树之外的文件：${t}`;
    }
    if (bin === 'security' && /find-(generic|internet)-password|dump-keychain|export/.test(rest.join(' '))) return '读取钥匙串凭证';
    for (const a of rest) if (isSecretPath(a)) return `命令涉及密钥/凭证文件：${a}`;
    if (
      bin === 'curl' &&
      rest.some(
        (a) =>
          /^(-d|--data.*|-F|--form.*|-T|--upload-file|--json)$/.test(a) ||
          /^-X(POST|PUT|PATCH|DELETE)?$/i.test(a) ||
          /^(POST|PUT|PATCH|DELETE)$/i.test(a),
      )
    )
      return '网络外发（curl 上传/写请求）';
    if (bin === 'wget' && rest.some((a) => /^--post-(data|file)/.test(a))) return '网络外发（wget POST）';
    if (NET_BINS.has(bin)) return `网络外发（${bin}）`;
    if (bin === 'rsync' && rest.some((a) => /^[\w.-]+@?[\w.-]*:/.test(a))) return '网络外发（rsync 到远端）';
    if (bin === 'npm' && rest[0] === 'publish') return '发布到 npm';
    if (bin === 'gh' && /^(pr|release|gist|repo)$/.test(rest[0] ?? '') && /^(create|edit|merge|upload|delete)$/.test(rest[1] ?? ''))
      return `GitHub 外发（gh ${rest[0]} ${rest[1]}）`;
  }
  return null;
}

const isReadOnlyTool = (raw: ApprovalRaw | null) =>
  Boolean(
    raw &&
    (raw.readOnly === true || /^(Read|Glob|Grep|LS|NotebookRead|read_file|view_file|list_dir|grep_search|find_by_name)$/i.test(raw.tool)),
  );

export function matchesAllowlist(command: string, allow: string[], cwd: string | null = null): boolean {
  const parsed = parseShellLine(command, { cwd });
  return parsed.ok && allow.length > 0 && parsed.segments.every((s) => matchesAllowlistSegment(s, allow));
}

export function autoEditCommandReason(
  command: string,
  allow: string[],
  root: string | null,
  cwd: string | null,
  projectScript?: (seg: ShellSegment) => boolean,
): string | null {
  const parsed = parseShellLine(command, { cwd });
  if (!parsed.ok) return parsed.reason;
  let dir = cwd ?? root;
  for (const seg of parsed.segments) {
    if (matchesAllowlistSegment(seg, allow) || projectScript?.(seg)) continue;
    const why = readOnlySegmentReason(seg, root, dir);
    if (why) return why;
    if (seg.tokens[0]?.text === 'cd') {
      const target = seg.tokens.find((t, i) => i > 0 && !t.text.startsWith('-'))?.text;
      dir = target ? path.resolve(dir ?? root ?? '/', target) : root;
    }
  }
  return null;
}

export const isSafeReadOnlyCommand = (command: string, root: string | null, cwd: string | null) =>
  autoEditCommandReason(command, [], root, cwd) === null;

export function describeSessionApproval(
  command: string | null,
  hardGate: boolean,
  sandboxEscape = false,
  cwd: string | null = null,
): SessionApprovalInfo {
  const none = (r: string): SessionApprovalInfo => ({ sessionPattern: null, sessionPatterns: [], sessionDisabledReason: r });
  if (sandboxEscape) return none('沙箱外执行每次都要单独确认，不可按任务记住');
  if (hardGate) return none('硬门禁命令（推送、递归删除、密钥、网络外发、工作树外写入）每次都必须单独确认，不可按任务记住');
  if (!command?.trim()) return none('无具体命令，无法按任务记住');
  if (unwrapShell(command).length > 400) return none('命令过长，无法安全地按任务记住');
  const parsed = parseShellLine(command, { cwd });
  if (!parsed.ok) return none(`${parsed.reason}，无法安全地按任务记住`);
  const patterns: string[] = [];
  for (const seg of parsed.segments) {
    const p = sessionPatternFor(seg);
    if ('reason' in p) return none(p.reason);
    if (!patterns.includes(p.pattern)) patterns.push(p.pattern);
  }
  return { sessionPattern: patterns.map(displayPattern).join('、'), sessionPatterns: patterns, sessionDisabledReason: null };
}

export const isSandboxEscapeInput = (raw: unknown): boolean => {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as { dangerouslyDisableSandbox?: unknown; BypassSandbox?: unknown };
  return r.dangerouslyDisableSandbox === true || r.BypassSandbox === true;
};
const isSandboxNetworkInput = (raw: unknown) =>
  Boolean(raw && typeof raw === 'object' && (raw as { sandboxNetwork?: unknown }).sandboxNetwork === true);

export function withSessionHints(a: ApprovalRequest): ApprovalRequest {
  const sandboxEscape = isSandboxEscapeInput(a.rawInput),
    networkEgress = isSandboxNetworkInput(a.rawInput);
  if (sandboxEscape || networkEgress)
    a = { ...a, ...(sandboxEscape ? { sandboxEscape } : {}), ...(networkEgress ? { networkEgress } : {}) };
  if (a.kind !== 'command') return { ...a, sessionPattern: null, sessionDisabledReason: NON_COMMAND_SESSION_REASON };
  const info = describeSessionApproval(a.command, a.hardGate, sandboxEscape, a.cwd);
  return { ...a, sessionPattern: info.sessionPattern, sessionDisabledReason: info.sessionDisabledReason };
}

export function evaluatePolicy(input: PolicyInput): PolicyDecision {
  const raw = input.raw;
  const kind: ApprovalKind = raw?.kind ?? (input.command ? 'command' : input.paths.length ? 'file_change' : 'other');
  if (raw?.swarmTool) return { action: 'approve', hardGate: false, kind: 'mcp_tool', reason: '本地 swarm-mcp 工具（身份由内核签发）' };

  const readOnly = input.permission === 'read_only' || input.forceReadOnly === true;
  if (input.unattendedLead && !readOnly) {
    return { action: 'approve', hardGate: false, kind, reason: '主控完全放行' };
  }
  const gate = hardGateReason(input);
  if (gate)
    return readOnly
      ? { action: 'deny', hardGate: true, kind, reason: `只读成员 + 硬门禁：${gate}` }
      : { action: 'ask', hardGate: true, kind, reason: `硬门禁：${gate}`, category: 'hard_gate' };
  const net = networkRequestReason(raw, input.seatRole === 'member' ? input.command : null);
  if (net)
    return readOnly
      ? { action: 'deny', hardGate: false, kind, reason: `只读成员：${net}` }
      : { action: 'ask', hardGate: false, kind, reason: `联网：${net}`, category: 'network' };
  if (input.command && isGitCommitCommand(input.command)) {
    return input.seatRole === 'lead' && !readOnly
      ? { action: 'ask', hardGate: false, kind, reason: '主控执行 git commit 需经用户确认' }
      : { action: 'deny', hardGate: false, kind, reason: 'Agent 不执行 git commit：交付时由内核代提交（report_done / submit_for_review）' };
  }
  if (readOnly) {
    if (kind === 'other' && isReadOnlyTool(raw)) return { action: 'approve', hardGate: false, kind, reason: '只读工具' };
    if (raw?.tool === 'ExitPlanMode') return { action: 'deny', hardGate: false, kind, reason: '保持只读：不允许退出计划模式' };
    return { action: 'deny', hardGate: false, kind, reason: '只读成员：拒绝写/执行' };
  }
  if (raw?.sandboxEscape || isSandboxEscapeInput(raw?.input))
    return { action: 'ask', hardGate: false, kind, reason: SANDBOX_ESCAPE_REASON, category: 'sandbox_escape' };
  if (input.command && matchesAllowlist(input.command, input.charter.autoApproveCommands, input.cwd))
    return { action: 'approve', hardGate: false, kind, reason: '命中成员命令白名单' };

  if (input.permission === 'full_access') return { action: 'approve', hardGate: false, kind, reason: '跳过确认档位' };
  if (input.permission === 'auto_edit') {
    if (kind === 'other' && isReadOnlyTool(raw)) return { action: 'approve', hardGate: false, kind, reason: '自动编辑：只读工具' };
    if (kind === 'file_change' && input.paths.length > 0 && input.paths.every((p) => !outside(p, input.writableRoot, input.cwd)))
      return { action: 'approve', hardGate: false, kind, reason: '自动编辑：工作树内文件修改' };
    if (kind === 'command' && input.command) {
      if (raw?.confined)
        return { action: 'approve', hardGate: false, kind, reason: '自动编辑：沙箱内执行的命令（写入与读取仍受沙箱约束）' };
      const why = autoEditCommandReason(
        input.command,
        input.charter.autoApproveCommands,
        input.writableRoot,
        input.cwd,
        input.projectScript,
      );
      return why === null
        ? { action: 'approve', hardGate: false, kind, reason: '自动编辑：只读排查命令 / 白名单命令 / 项目验证脚本（逐段校验）' }
        : { action: 'ask', hardGate: false, kind, reason: `自动编辑档位：命令需确认（${why}）` };
    }
    return { action: 'ask', hardGate: false, kind, reason: '自动编辑档位：命令需确认' };
  }
  return { action: 'ask', hardGate: false, kind, reason: '逐项确认档位' };
}
