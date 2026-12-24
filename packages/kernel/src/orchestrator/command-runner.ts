import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeDirTree, spawnCapturedProcess } from './checks/review-check-runner';
import { gitDirsOf } from '../worktree/git';
import { parseShellLine, unwrapShell } from './shell-safety';

/**
 * Execution side of member command requests (docs/ORCHESTRATION_REBUILD.md §8). A lead-approved command runs only as
 * one explicit argv (no shell, no wrapper, no inline interpreter code) inside a kernel-built OS sandbox that keeps the
 * credential, file and network limits: credential stores and kernel data unreadable, writes confined to the member's
 * worktree and a private scratch dir, network off unless the lead granted it. Where that sandbox cannot be enforced
 * the command is refused, never run unconfined.
 */
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const COMMAND_TIMEOUT_MS = 120_000;
const OUTPUT_BYTES = 8_000;

/** Programs that would turn one approved command into an arbitrary one: shells, wrappers, privilege and launch tools. */
const REFUSED_BINS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'csh',
  'tcsh',
  'nu',
  'pwsh',
  'powershell',
  'sudo',
  'su',
  'doas',
  'env',
  'xargs',
  'nohup',
  'exec',
  'eval',
  'command',
  'builtin',
  'time',
  'nice',
  'timeout',
  'watch',
  'script',
  'expect',
  'osascript',
  'open',
  'launchctl',
  'crontab',
  'at',
  'batch',
  'screen',
  'tmux',
  'git',
  'security',
  'defaults',
  'chmod',
  'chown',
  'ln',
]);
/** Interpreters refused only with inline code; running a script file from the worktree is allowed. */
const INLINE_CODE: Record<string, ReadonlySet<string>> = {
  node: new Set(['-e', '--eval', '-p', '--print']),
  deno: new Set(['eval']),
  bun: new Set(['-e', '--eval', '-p', '--print']),
  python: new Set(['-c']),
  python3: new Set(['-c']),
  ruby: new Set(['-e']),
  perl: new Set(['-e', '-E']),
  php: new Set(['-r']),
};

export type CommandPlan = { ok: true; argv: string[] } | { ok: false; reason: string };

/** Accepts exactly one plain command and returns its argv; anything that needs a shell is refused with a reason. */
export function planCommand(command: string): CommandPlan {
  // The shared parser unwraps `bash -c "…"`; a wrapped command is still a shell invocation and is refused.
  if (unwrapShell(command) !== command.trim())
    return { ok: false, reason: '不能申请执行 shell（bash -c 等）：只能申请单条命令，不经 shell 执行' };
  const parsed = parseShellLine(command);
  if (!parsed.ok) return { ok: false, reason: `命令无法按单条命令执行：${parsed.reason}` };
  if (/[>]/.test(command.replace(/'[^']*'|"[^"]*"/g, ''))) return { ok: false, reason: '命令含重定向；只能申请单条命令，不经 shell 执行' };
  if (parsed.segments.length !== 1) return { ok: false, reason: '只能申请单条命令（不支持 ;、&&、|），请拆成多次申请' };
  const tokens = parsed.segments[0]!.tokens;
  if (tokens.some((t) => t.glob)) return { ok: false, reason: '命令含通配符；不经 shell 执行时不会展开，请写出具体路径' };
  const argv = tokens.map((t) => t.text);
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0] ?? '')) return { ok: false, reason: '不支持在命令前设置环境变量' };
  const bin = path.basename(argv[0] ?? '');
  if (!bin) return { ok: false, reason: '命令为空' };
  if (REFUSED_BINS.has(bin)) return { ok: false, reason: `不能申请执行 ${bin}：它会把一条命令变成任意命令，或属于内核负责的操作` };
  const inline = INLINE_CODE[bin.replace(/[\d.]+$/, '')] ?? INLINE_CODE[bin];
  if (inline && argv.slice(1).some((a) => inline.has(a)))
    return { ok: false, reason: `不能申请执行带内联代码的 ${bin}；请把代码写成工作树内的脚本文件` };
  return { ok: true, argv };
}

export interface CommandRunRequest {
  argv: string[];
  cwd: string;
  network: boolean;
  denyRead: readonly string[];
  signal: AbortSignal;
}
export interface CommandRun {
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  /** Set when the command was not started because its limits could not be enforced here. */
  refused?: string;
}
export type CommandRunner = (req: CommandRunRequest) => Promise<CommandRun>;

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bnpm_[A-Za-z0-9]{30,}/g,
  /(\bBearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi,
  /(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd)\b\s*[:=]\s*)["']?[^\s"']{6,}/gi,
];

/** Masks credential-shaped text before command output reaches the board, the lead or a model. */
export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce(
    (acc, re) =>
      acc.replace(re, (m, prefix?: string) => (typeof prefix === 'string' && m.startsWith(prefix) ? `${prefix}[已隐去]` : '[已隐去]')),
    text,
  );
}

const sbString = (p: string) => `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
export const expandHome = (p: string, home: string) => (p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : p);

const protectionRules = (root: string, gitDirs: readonly string[], keep: readonly string[]): string[] => [
  ...[...new Set([root, ...keep].flatMap((p) => [p, real(p)]))].map(
    (p) => `(deny file-write-create file-write-unlink (literal ${sbString(p)}))`,
  ),
  ...[
    ...new Set([path.join(root, '.git'), ...gitDirs].flatMap((p) => [p, path.join(real(path.dirname(p)), path.basename(p)), real(p)])),
  ].map((p) => `(deny file-write* (subpath ${sbString(p)}))`),
];

/** Seatbelt profile: everything allowed except credential reads, writes outside `writable`, and (optionally) network. */
export function commandSandboxProfile(o: {
  writable: readonly string[];
  denyRead: readonly string[];
  network: boolean;
  home: string;
  /**
   * The checkout the command works in. The kernel runs Git there later, outside any sandbox, so its Git link and Git
   * directories stay read-only and the root cannot be replaced: a command must not point Git at a repository of its own.
   */
  checkout: { root: string; gitDirs: readonly string[] };
  /** Writable directories that must not themselves be removed, renamed or replaced. */
  keep?: readonly string[];
}): string {
  const deny = [
    ...new Set(
      o.denyRead.flatMap((p) => {
        const abs = expandHome(p, o.home);
        return [abs, real(abs)];
      }),
    ),
  ];
  const writable = [...new Set(o.writable.flatMap((p) => [p, real(p)]))];
  return [
    '(version 1)',
    '(allow default)',
    `(deny file-write* (require-all ${writable.map((w) => `(require-not (subpath ${sbString(w)}))`).join(' ')} (require-not (subpath "/dev"))))`,
    ...deny.map((p) => `(deny file-read* (subpath ${sbString(p)}))`),
    // Later rules win. The root itself may not be renamed or replaced either: a new directory could bring its own `.git`.
    ...protectionRules(o.checkout.root, o.checkout.gitDirs, o.keep ?? []),
    ...(o.network ? [] : ['(deny network*)']),
  ].join('\n');
}

/** Appended to a failed run's report so the member and the lead stop retrying what this environment cannot do. */
export const COMMAND_ENV_NOTE =
  '代执行环境说明：读权限与成员沙箱相同（HOME 是真实家目录，但凭证目录与密钥文件不可读），只能写你的工作树（其中的 .git 不可写）和一次性临时目录，未获批时断网，环境变量只保留 PATH、HOME 和 LANG，单次最长 120 秒。无头浏览器和共享内存在这里可用，访问本机端口需获批联网。写到草稿目录等工作树外的路径会失败：把脚本、浏览器配置目录和输出改到工作树内再申请；缺少依赖时用装有依赖的解释器绝对路径。因其余限制失败的命令，换个写法重新申请也不会成功，请改由能访问这些资源的一方处理，或向用户说明。';

export const runSandboxedCommand: CommandRunner = async (req) => {
  if (process.platform !== 'darwin' || !fs.existsSync(SANDBOX_EXEC)) {
    return {
      exitCode: null,
      timedOut: false,
      output: '',
      refused: '本机无法强制执行命令的凭证、文件与网络限制（需要 macOS sandbox-exec），已拒绝执行',
    };
  }
  if (req.signal.aborted) return { exitCode: null, timedOut: false, output: '', refused: '命令执行已取消' };
  let gitDirs: string[];
  try {
    gitDirs = await gitDirsOf(req.cwd);
  } catch {
    return { exitCode: null, timedOut: false, output: '', refused: '无法确认工作树的 Git 目录，不能保证命令不改动它，已拒绝执行' };
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-cmd-'));
  const home = os.homedir();
  try {
    const profile = commandSandboxProfile({
      writable: [req.cwd, scratch],
      denyRead: req.denyRead,
      network: req.network,
      home,
      checkout: { root: req.cwd, gitDirs },
    });
    // The member's own sandbox keeps the real HOME and relies on the read-deny list; so does this run, so whatever the
    // member can use (user-level packages, browser and toolchain caches) works here too. Credential files stay
    // unreadable through the same list, HOME stays unwritable, and no variable beyond this minimal set is inherited.
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      TMPDIR: scratch,
      TERM: 'dumb',
      LANG: process.env.LANG ?? 'en_US.UTF-8',
      npm_config_cache: path.join(scratch, 'npm-cache'),
      XDG_CACHE_HOME: path.join(scratch, 'cache'),
    };
    const res = await spawnCapturedProcess(SANDBOX_EXEC, ['-p', profile, ...req.argv], {
      cwd: req.cwd,
      env,
      timeoutMs: COMMAND_TIMEOUT_MS,
      outputBytes: OUTPUT_BYTES,
      signal: req.signal,
    });
    if (res.startupError) {
      return { exitCode: null, timedOut: false, output: '', refused: redactSecrets(res.startupError) };
    }
    const timeoutSeconds = Math.max(1, Math.round(COMMAND_TIMEOUT_MS / 1_000));
    const raw = [res.timedOut ? `执行超时（${timeoutSeconds} 秒）。` : null, req.signal.aborted ? '执行已取消。' : null, res.logs]
      .filter(Boolean)
      .join('\n');
    return { exitCode: res.exitCode, timedOut: res.timedOut, output: redactSecrets(raw) };
  } finally {
    await removeDirTree(scratch).catch(() => undefined);
  }
};
