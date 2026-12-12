import path from 'node:path';

export interface ShellToken {
  text: string;
  quoted: boolean;
  glob: boolean;
}
export interface ShellSegment {
  tokens: ShellToken[];
  text: string;
}
export type ParsedShellLine = { ok: true; segments: ShellSegment[] } | { ok: false; reason: string };
export interface ParseOptions {
  cwd?: string | null;
}
export type SegmentPattern = { pattern: string } | { reason: string };

const SHELL_WRAP = /^\s*(?:\/\S*\/)?(?:zsh|bash|sh)\s+-l?c\s+(['"]?)([\s\S]*)\1\s*$/;
const PWD_ALIASES = ['$PWD', '${PWD}', '$(pwd)'];
const PWD_BOUNDARY = /^(?:$|[ \t;|&])/;
const CD_LIKE = new Set(['cd', 'pushd', 'popd']);
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

export const unwrapShell = (command: string): string => {
  const m = command.match(SHELL_WRAP);
  return (m ? m[2]! : command).trim();
};

function matchPwdAlias(src: string, i: number): number {
  for (const a of PWD_ALIASES) {
    for (const w of [a, `"${a}"`]) {
      if (src.startsWith(w, i) && PWD_BOUNDARY.test(src.slice(i + w.length, i + w.length + 1))) return w.length;
    }
  }
  return 0;
}

export function parseShellLine(input: string, opts: ParseOptions = {}): ParsedShellLine {
  const src = unwrapShell(input);
  if (!src) return { ok: false, reason: '空命令' };
  if (/[\r\n]/.test(src) || /[\r\n]/.test(input.trim())) return { ok: false, reason: '多行命令' };
  const segments: ShellSegment[] = [];
  let tokens: ShellToken[] = [],
    cur: ShellToken | null = null;
  const fail = (reason: string): ParsedShellLine => ({ ok: false, reason });
  const endTok = () => {
    if (cur) tokens.push(cur);
    cur = null;
  };
  const tok = (): ShellToken => (cur ??= { text: '', quoted: false, glob: false });
  const endSeg = (): string | null => {
    endTok();
    if (!tokens.length) return '命令语法不完整（连接符两侧缺少命令）';
    segments.push({ tokens, text: tokens.map((t) => t.text).join(' ') });
    tokens = [];
    return null;
  };

  for (let i = 0; i < src.length;) {
    const c = src[i]!,
      next = src[i + 1];
    if (c === '\n' || c === '\r') return fail('多行命令');
    if (opts.cwd && !cur && (c === '$' || c === '"')) {
      const w = matchPwdAlias(src, i);
      const moved = segments.some((s) => CD_LIKE.has(s.tokens[0]?.text ?? '')) || CD_LIKE.has(tokens[0]?.text ?? '');
      if (w > 0 && !moved) {
        const t = tok();
        t.text = opts.cwd;
        t.quoted = true;
        i += w;
        continue;
      }
    }
    if (c === "'") {
      const close = src.indexOf("'", i + 1);
      if (close < 0) return fail('引号不匹配');
      const t = tok();
      t.text += src.slice(i + 1, close);
      t.quoted = true;
      i = close + 1;
      continue;
    }
    if (c === '"') {
      const t = tok();
      t.quoted = true;
      i++;
      let closed = false;
      while (i < src.length) {
        const d = src[i]!;
        if (d === '"') {
          closed = true;
          i++;
          break;
        }
        if (d === '`' || d === '$') return fail('含命令替换或变量展开（`、$(…)、$VAR）');
        if (d === '\n' || d === '\r') return fail('多行命令');
        if (d === '\\' && i + 1 < src.length) {
          t.text += src[i + 1];
          i += 2;
          continue;
        }
        t.text += d;
        i++;
      }
      if (!closed) return fail('引号不匹配');
      continue;
    }
    if (c === '\\') {
      if (next === undefined || next === '\n') return fail('多行命令');
      tok().text += next;
      i += 2;
      continue;
    }
    if (c === '`' || c === '$') return fail('含命令替换或变量展开（`、$(…)、$VAR）');
    if (c === '(' || c === ')') return fail('含子 shell 或分组括号');
    if (c === '<') return fail('含输入重定向、heredoc 或进程替换');
    if (c === ' ' || c === '\t') {
      endTok();
      i++;
      continue;
    }
    if (c === '#' && !cur) break;
    if (c === ';' || (c === '&' && next === '&') || c === '|') {
      const err = endSeg();
      if (err) return fail(err);
      i += c === ';' ? 1 : next === c || (c === '|' && next === '&') ? 2 : 1;
      continue;
    }
    if (c === '>' || (c === '&' && next === '>')) {
      const p = cur as ShellToken | null;
      if (c === '>' && p && !p.quoted && /^\d$/.test(p.text)) cur = null;
      else endTok();
      i += c === '&' ? 2 : 1;
      if (src[i] === '>' || src[i] === '|') i++;
      while (src[i] === ' ' || src[i] === '\t') i++;
      if (src[i] === '&' && /\d/.test(src[i + 1] ?? '')) {
        i += 2;
        continue;
      }
      const m = src.slice(i).match(/^\/dev\/null(?=$|[\s;&|])/);
      if (!m) return fail('含输出重定向（会写文件）');
      i += m[0].length;
      continue;
    }
    if (c === '&') return fail('含后台执行符 &');
    const t = tok();
    if (c === '*' || c === '?' || c === '[') t.glob = true;
    t.text += c;
    i++;
  }
  const err = endSeg();
  return err ? fail(err) : { ok: true, segments };
}

const READONLY_BINS = new Set([
  'ls',
  'pwd',
  'cat',
  'head',
  'tail',
  'wc',
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'find',
  'stat',
  'file',
  'which',
  'type',
  'tree',
  'du',
  'basename',
  'dirname',
  'realpath',
  'echo',
  'printf',
  'true',
  'cut',
  'tr',
  'nl',
  'column',
  'diff',
  'cmp',
  'sort',
  'uniq',
  'jq',
  'sed',
  'git',
  'cd',
  'date',
  'whoami',
  'uname',
]);
const CONTENT_READERS = new Set([
  'cat',
  'head',
  'tail',
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'sed',
  'jq',
  'diff',
  'cmp',
  'nl',
  'cut',
  'sort',
  'uniq',
]);
const SECRET_EXTS = new Set(['pem', 'key', 'p12', 'json', 'env', 'netrc', 'npmrc', 'pypirc']);
const FIND_DANGER = new Set(['-exec', '-execdir', '-delete', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls']);
const GIT_READONLY = new Set([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
  'ls-files',
  'blame',
  'describe',
  'shortlog',
  'grep',
  'merge-base',
  'rev-list',
  'show-ref',
  'cat-file',
  'branch',
  'tag',
  'remote',
  'stash',
  'config',
  'worktree',
]);
const GIT_SAFE_GLOBAL = new Set(['--no-pager', '-P', '--no-optional-locks']);
const SAFE_SED_SCRIPT = /^(?:(?:\d+|\$)(?:,(?:\d+|\$|\+\d+))?p|\/(?:[^/\\]|\\.)*\/p|\d+q|=)$/;

const flagCluster = (a: string, ch: string) => /^-[A-Za-z]+$/.test(a) && a.slice(1).includes(ch);
const globIsSafe = (t: ShellToken) => {
  if (!t.glob) return true;
  const leaf = t.text.split('/').pop() ?? '';
  const ext = leaf.match(/\.([A-Za-z0-9]+)$/)?.[1];
  return Boolean(ext && !/[*?[]/.test(ext) && !SECRET_EXTS.has(ext.toLowerCase()) && !leaf.startsWith('.'));
};
const insideRoot = (p: string, root: string | null, cwd: string | null) => {
  if (p === '/dev/null' || p === '-') return true;
  if (!root || p.startsWith('~')) return false;
  const rel = path.relative(path.resolve(root), path.resolve(cwd ?? root, p));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
};
const escapingPath = (a: string) =>
  a.startsWith('/') || a.startsWith('~') || a === '..' || a.startsWith('../') || a.includes('/../') || a.endsWith('/..');

function gitReason(args: string[]): string | null {
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) {
    const a = args[i]!;
    if (GIT_SAFE_GLOBAL.has(a)) i++;
    else if (a === '-C') i += 2;
    else return `git 全局参数 ${a} 可改变配置或执行外部程序`;
  }
  const sub = args[i];
  if (!sub) return 'git 缺少子命令';
  if (!GIT_READONLY.has(sub)) return `git ${sub} 不是只读子命令`;
  const rest = args.slice(i + 1);
  if (rest.some((a) => a.startsWith('--output') || a === '--ext-diff' || a.startsWith('--exec') || a === '-o'))
    return `git ${sub} 含写文件/外部程序参数`;
  const pos = rest.filter((a) => !a.startsWith('-')),
    listing = rest.includes('--list') || rest.includes('-l');
  if (sub === 'branch')
    return rest.some((a) =>
      /^(-[dDmMcCfu]|--delete|--move|--copy|--force|--set-upstream-to.*|--unset-upstream|--edit-description)$/.test(a),
    )
      ? 'git branch 修改分支'
      : pos.length && !listing
        ? 'git branch <名称> 会创建分支'
        : null;
  if (sub === 'tag')
    return rest.some((a) => /^(-[dasmfuF]|--delete|--annotate|--sign|--message.*|--force|--file.*)$/.test(a))
      ? 'git tag 修改标签'
      : pos.length && !listing
        ? 'git tag <名称> 会创建标签'
        : null;
  if (sub === 'remote') return rest.every((a) => a === '-v' || a === '--verbose') ? null : 'git remote 仅 -v 为只读';
  if (sub === 'stash') return rest[0] === 'list' || rest[0] === 'show' ? null : 'git stash 仅 list/show 为只读';
  if (sub === 'config')
    return ['--get', '--get-all', '--get-regexp', '--list', '-l'].includes(rest[0] ?? '') ? null : 'git config 仅查询为只读';
  if (sub === 'worktree') return rest[0] === 'list' ? null : 'git worktree 仅 list 为只读';
  return null;
}

export function readOnlySegmentReason(seg: ShellSegment, root: string | null, cwd: string | null): string | null {
  const [first, ...restTok] = seg.tokens;
  if (!first) return '空命令';
  if (ENV_ASSIGN.test(first.text)) return '带环境变量前缀';
  const bin = first.text;
  if (bin.includes('/')) return `以路径调用 ${bin}`;
  if (!READONLY_BINS.has(bin)) return `${bin} 不在只读排查命令清单`;
  const args = restTok.map((t) => t.text);
  for (const t of restTok) {
    if (!t.text.startsWith('-') && escapingPath(t.text) && !insideRoot(t.text, root, cwd)) return `访问工作树之外的路径：${t.text}`;
    if (CONTENT_READERS.has(bin) && !globIsSafe(t)) return `通配符 ${t.text} 可能展开到敏感文件`;
  }
  switch (bin) {
    case 'find':
      return args.some((a) => FIND_DANGER.has(a)) ? 'find 含 -exec/-delete 等执行或写入参数' : null;
    case 'sed': {
      if (args.some((a) => a === '--in-place' || a.startsWith('--in-place=') || flagCluster(a, 'i') || /^-i/.test(a)))
        return 'sed -i 会就地改写文件';
      if (args.some((a) => a === '-f' || a.startsWith('--file') || flagCluster(a, 'f'))) return 'sed -f 脚本文件无法校验';
      const scripts: string[] = [];
      for (let k = 0; k < args.length; k++) {
        if (args[k] === '-e' || args[k] === '--expression') scripts.push(args[++k] ?? '');
        else if (args[k]!.startsWith('--expression=')) scripts.push(args[k]!.slice(13));
      }
      if (!scripts.length) {
        const p = args.find((a) => !a.startsWith('-'));
        if (p !== undefined) scripts.push(p);
      }
      return !scripts.length || !scripts.every((s) => SAFE_SED_SCRIPT.test(s.replace(/\s+/g, '')))
        ? 'sed 脚本不是纯打印（仅允许 Np / N,Mp / /re/p）'
        : null;
    }
    case 'sort':
      return args.some((a) => a === '-o' || a.startsWith('--output') || a.startsWith('--compress-program') || /^-[A-Za-z]*o/.test(a))
        ? 'sort -o 会写文件'
        : null;
    case 'uniq':
      return args.filter((a) => !a.startsWith('-')).length > 1 ? 'uniq 第二个参数会写文件' : null;
    case 'rg':
      return args.some((a) => a.startsWith('--pre') || a === '--search-zip' || flagCluster(a, 'z')) ? 'rg --pre/-z 会执行外部程序' : null;
    case 'tree':
      return args.some((a) => a === '-o' || a.startsWith('--output')) ? 'tree -o 会写文件' : null;
    case 'date':
      return args.some((a) => a === '-s' || a.startsWith('--set')) ? 'date -s 会修改系统时间' : null;
    case 'git':
      return gitReason(args);
    default:
      return null;
  }
}

function segmentDangerReason(seg: ShellSegment): string | null {
  const bin = seg.tokens[0]?.text ?? '',
    args = seg.tokens.slice(1).map((t) => t.text);
  if (bin === 'find' && args.some((a) => FIND_DANGER.has(a))) return 'find 含 -exec/-delete';
  if (bin === 'sed' && args.some((a) => /^-[A-Za-z]*i/.test(a) || a.startsWith('--in-place'))) return 'sed -i';
  if (bin === 'rg' && args.some((a) => a.startsWith('--pre'))) return 'rg --pre';
  if (bin === 'tree' && args.some((a) => a === '-o' || a.startsWith('--output'))) return 'tree -o';
  if (bin === 'sort' && args.some((a) => a === '-o' || a.startsWith('--output') || a.startsWith('--compress-program'))) return 'sort -o';
  if (
    bin === 'git' &&
    args.some(
      (a) => a.startsWith('--output') || a === '--ext-diff' || a === '-c' || a.startsWith('--config-env') || a.startsWith('--exec-path'),
    )
  )
    return 'git 写文件/外部程序参数';
  return null;
}

const EXACT_PATTERN_PREFIX = '=';
export const displayPattern = (pat: string) => (pat.startsWith(EXACT_PATTERN_PREFIX) ? `${pat.slice(1)}（仅此完整命令）` : pat);
const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

const shellQuote = (tokens: ShellToken[]): string =>
  tokens
    .map((t) =>
      t.glob && !t.quoted && /^[A-Za-z0-9_@%+=:,./*?[\]-]+$/.test(t.text)
        ? t.text
        : t.text && SAFE_WORD.test(t.text)
          ? t.text
          : `'${t.text.replace(/'/g, `'\\''`)}'`,
    )
    .join(' ');

function parseAllowlistPattern(pat: string): { kind: 'exact' | 'prefix'; tokens: ShellToken[] } | null {
  const p = pat.trim();
  if (!p) return null;
  let kind: 'exact' | 'prefix';
  let src: string;
  if (p.startsWith(EXACT_PATTERN_PREFIX)) {
    kind = 'exact';
    src = p.slice(1);
  } else if (p.endsWith(' *')) {
    kind = 'prefix';
    src = p.slice(0, -2);
  } else {
    return null;
  }
  const parsed = parseShellLine(src);
  return parsed.ok && parsed.segments.length === 1 && parsed.segments[0]!.tokens.length > 0
    ? { kind, tokens: parsed.segments[0]!.tokens }
    : null;
}

export const findInvalidAllowlistPattern = (patterns: readonly string[]): string | null =>
  patterns.find((p) => parseAllowlistPattern(p) === null) ?? null;

const tokEq = (a: ShellToken, b: ShellToken) => a.text === b.text && a.glob === b.glob;

export function matchesAllowlistSegment(seg: ShellSegment, allow: string[]): boolean {
  if (segmentDangerReason(seg)) return false;
  const toks = seg.tokens;
  for (const raw of allow) {
    const spec = parseAllowlistPattern(raw);
    if (!spec || toks.length < spec.tokens.length || (spec.kind === 'exact' && toks.length !== spec.tokens.length)) continue;
    if (spec.tokens.every((t, i) => tokEq(t, toks[i]!))) return true;
  }
  return false;
}

const INTERPRETERS = new Set([
  'python',
  'python3',
  'python2',
  'node',
  'deno',
  'ruby',
  'perl',
  'php',
  'bash',
  'sh',
  'zsh',
  'fish',
  'eval',
  'exec',
  'source',
  '.',
  'sudo',
  'env',
  'xargs',
  'osascript',
  'awk',
  'gawk',
  'nohup',
  'time',
  'command',
  'timeout',
  'watch',
  'ssh',
  'open',
]);
const SUBCOMMAND_TOOLS: Record<string, Set<string>> = {
  npm: new Set(['test', 't', 'run', 'run-script', 'ls', 'outdated', 'view', 'why']),
  pnpm: new Set(['test', 'run', 'ls', 'outdated', 'why', 'typecheck', 'build', 'lint']),
  yarn: new Set(['test', 'run', 'typecheck', 'build', 'lint', 'why']),
  bun: new Set(['test', 'run']),
  cargo: new Set(['test', 'build', 'check', 'clippy', 'fmt', 'tree']),
  go: new Set(['test', 'build', 'vet', 'list']),
  git: new Set([
    'status',
    'log',
    'diff',
    'show',
    'rev-parse',
    'ls-files',
    'blame',
    'describe',
    'shortlog',
    'grep',
    'merge-base',
    'rev-list',
  ]),
  make: new Set([]),
};
const TOOL_WILDCARD = new Set([
  'vitest',
  'jest',
  'tsc',
  'eslint',
  'pytest',
  'mypy',
  'ruff',
  'prettier',
  'ls',
  'pwd',
  'cat',
  'head',
  'tail',
  'wc',
  'grep',
  'rg',
  'find',
  'stat',
  'file',
  'which',
  'tree',
  'du',
]);

export function sessionPatternFor(seg: ShellSegment): SegmentPattern {
  const toks = seg.tokens.map((t) => t.text),
    bin = toks[0] ?? '';
  if (ENV_ASSIGN.test(bin)) return { reason: '带环境变量前缀的命令不可按任务记住' };
  const base = path.basename(bin);
  if (INTERPRETERS.has(base)) return { reason: `${base} 可执行任意代码，不可按任务记住` };
  const danger = segmentDangerReason(seg);
  if (danger) return { reason: `含危险参数（${danger}），不可按任务记住` };
  const exact = `${EXACT_PATTERN_PREFIX}${shellQuote(seg.tokens)}`;
  if (exact.length > 200) return { reason: '命令过长（>200 字符），不可按任务记住' };
  const verified = (pattern: string): SegmentPattern =>
    matchesAllowlistSegment(seg, [pattern]) ? { pattern } : { reason: '含引号与通配符混用或无法无损保存的参数，不可按任务记住' };
  const prefix = (n: number): SegmentPattern =>
    seg.tokens.slice(0, n).every((t) => !t.glob) ? verified(`${shellQuote(seg.tokens.slice(0, n))} *`) : verified(exact);
  if (bin.includes('/')) return verified(exact);

  if (bin === 'npx' || (bin === 'pnpm' && toks[1] === 'exec') || (bin === 'npm' && toks[1] === 'exec')) {
    const skip = bin === 'npx' ? 1 : 2,
      rest = toks.slice(skip);
    if (rest.some((a) => a === '-c' || a === '--call' || a.startsWith('--package') || a === '-p'))
      return { reason: 'npx -c/--package 可执行任意命令，不可按任务记住' };
    if (!rest[0] || !/^[@a-z0-9][\w./@-]*$/i.test(rest[0])) return { reason: 'npx 目标包无法识别，不可按任务记住' };
    return prefix(skip + 1);
  }
  const subs = SUBCOMMAND_TOOLS[bin];
  if (subs) {
    const sub = toks[1];
    if (sub && !sub.startsWith('-')) {
      if (bin === 'make') return prefix(2);
      if ((sub === 'run' || sub === 'run-script') && toks[2] && !toks[2].startsWith('-')) return prefix(3);
      if (subs.has(sub) && sub !== 'run' && sub !== 'run-script') return prefix(2);
    }
    return verified(exact);
  }
  return TOOL_WILDCARD.has(bin) ? prefix(1) : verified(exact);
}
