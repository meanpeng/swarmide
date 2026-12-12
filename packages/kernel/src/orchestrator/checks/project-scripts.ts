import fs from 'node:fs';
import path from 'node:path';
import { gitExec } from '../../worktree/git';
import { parseShellLine, type ShellSegment } from '../shell-safety';

export interface ProjectScriptEnv {
  readFile(file: string): string | null;
  isFile(file: string): boolean;
  listDirs(dir: string): string[];
  unchangedSince(root: string, baseSha: string, rel: string): boolean | Promise<boolean>;
}

export const systemProjectScriptEnv: ProjectScriptEnv = {
  readFile: (file) => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  },
  isFile: (file) => {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  },
  listDirs: (dir) => {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      return [];
    }
  },
  async unchangedSince(root, baseSha, rel) {
    const exists = await gitExec(root, ['cat-file', '-e', `${baseSha}:${rel}`], 5000);
    if (exists.code !== 0) return false;
    const diff = await gitExec(root, ['diff', '--quiet', baseSha, '--', rel], 5000);
    return diff.code === 0;
  },
};

export interface ProjectScriptContext {
  cwd: string;
  root: string;
  baseSha: string | null;
}

const SAFE_SCRIPT_NAME =
  /^(?:test|tests|typecheck|type-check|tsc|lint|build|check|verify|validate|format:check|(?:test|lint|typecheck|type-check|build|check):[\w:.-]+)$/;
export const isProjectCheckName = (name: string): boolean => name.length <= 100 && name.trim() === name && SAFE_SCRIPT_NAME.test(name);
const FORBIDDEN_TEXT =
  /\b(?:curl|wget|ssh|scp|sftp|rsync|nc|ncat|telnet|sudo|su|eval|chmod|chown|kill|pkill|dd|open)\b|\bgit\s+(?:push|commit|reset|clean|checkout|rebase|merge|fetch|pull|clone|remote)\b|\brm\s+-[a-z]*[rf]|\b(?:npm|pnpm|yarn)\s+(?:publish|install|i|ci|add|exec|dlx)\b|\bnpx\b/i;
const ALLOWED_TOOLS = new Set(['tsc', 'vitest', 'jest', 'eslint', 'prettier', 'vite', 'esbuild', 'mocha', 'stylelint', 'markdownlint']);
const SAFE_ENV = /^(?:NODE_ENV|CI|FORCE_COLOR|NO_COLOR)=[\w.-]*$/;
const NODE_BAD_FLAGS =
  /^(?:-e|-p|--eval|--print|-r|--require|--import|--loader|--experimental-loader|--inspect.*|-i|--interactive|--env-file.*)$/;
const NODE_TEST_FLAGS =
  /^--(?:test|test-concurrency=\d+|test-reporter=[\w./-]+|test-name-pattern=[\w .:/-]+|test-only|experimental-test-coverage)$/;
const MAX_DEPTH = 3;

const isInside = (root: string, p: string) => {
  const rel = path.relative(path.resolve(root), path.resolve(p));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
};
const safePathArg = (a: string) =>
  !a.startsWith('-') && !a.startsWith('/') && !a.startsWith('~') && !a.split('/').includes('..') && /^[\w@%+=:,./*-]+$/.test(a);
const isSafeNodeTest = (args: string[]) =>
  !args.some((a) => NODE_BAD_FLAGS.test(a)) &&
  args.filter((a) => a.startsWith('-')).every((a) => NODE_TEST_FLAGS.test(a)) &&
  args.filter((a) => !a.startsWith('-')).every(safePathArg);

interface Pkg {
  dir: string;
  json: { name?: string; scripts?: Record<string, unknown>; workspaces?: unknown };
}

function nearestPackage(ctx: ProjectScriptContext, env: ProjectScriptEnv, from = ctx.cwd): Pkg | null {
  for (let dir = path.resolve(from); isInside(ctx.root, dir); dir = path.dirname(dir)) {
    const text = env.readFile(path.join(dir, 'package.json'));
    if (text !== null) {
      try {
        const json = JSON.parse(text);
        return json && typeof json === 'object' ? { dir, json } : null;
      } catch {
        return null;
      }
    }
    if (path.dirname(dir) === dir) break;
  }
  return null;
}

async function pristine(pkgDir: string, file: string, ctx: ProjectScriptContext, env: ProjectScriptEnv): Promise<boolean> {
  if (!ctx.baseSha) return false;
  const rel = path.relative(path.resolve(ctx.root), path.resolve(pkgDir, file));
  return !rel.startsWith('..') && (await env.unchangedSince(ctx.root, ctx.baseSha, rel));
}

function workspacePackages(root: Pkg, env: ProjectScriptEnv): Pkg[] | null {
  const ws = root.json.workspaces;
  const globs = Array.isArray(ws)
    ? ws
    : ws && typeof ws === 'object' && Array.isArray((ws as { packages?: unknown }).packages)
      ? (ws as { packages: unknown[] }).packages
      : null;
  if (!globs) return null;
  const out: Pkg[] = [];
  for (const g of globs) {
    if (typeof g !== 'string') return null;
    const dirs =
      g.endsWith('/*') && !g.slice(0, -2).includes('*')
        ? env.listDirs(path.join(root.dir, g.slice(0, -2))).map((n) => path.join(root.dir, g.slice(0, -2), n))
        : !g.includes('*')
          ? [path.join(root.dir, g)]
          : null;
    if (!dirs) return null;
    for (const dir of dirs) {
      const text = env.readFile(path.join(dir, 'package.json'));
      if (text === null) continue;
      try {
        out.push({ dir, json: JSON.parse(text) });
      } catch {
        return null;
      }
    }
  }
  return out;
}

async function toolBody(tokens: string[], pkg: Pkg, ctx: ProjectScriptContext, env: ProjectScriptEnv, depth: number): Promise<boolean> {
  let i = 0;
  while (i < tokens.length && SAFE_ENV.test(tokens[i]!)) i++;
  const bin = tokens[i],
    args = tokens.slice(i + 1);
  if (!bin) return false;
  if (ALLOWED_TOOLS.has(bin)) return true;
  if (bin === 'node') {
    if (args.includes('--test')) return isSafeNodeTest(args);
    if (args.some((a) => NODE_BAD_FLAGS.test(a))) return false;
    const file = args.find((a) => !a.startsWith('-'));
    return !!file && safePathArg(file) && env.isFile(path.resolve(pkg.dir, file)) && (await pristine(pkg.dir, file, ctx, env));
  }
  if (bin === 'npm' && (args[0] === 'test' || args[0] === 't') && args.length === 1) return scriptOk('test', pkg, ctx, env, depth + 1);
  if (bin === 'npm' && (args[0] === 'run' || args[0] === 'run-script') && args.length === 2)
    return scriptOk(args[1]!, pkg, ctx, env, depth + 1);
  return false;
}

async function scriptOk(name: string, pkg: Pkg, ctx: ProjectScriptContext, env: ProjectScriptEnv, depth = 0): Promise<boolean> {
  if (depth > MAX_DEPTH || !(await pristine(pkg.dir, 'package.json', ctx, env))) return false;
  const scripts = pkg.json.scripts ?? {};
  if (typeof scripts[name] !== 'string') return false;
  for (const n of [`pre${name}`, name, `post${name}`]) {
    const text = scripts[n];
    if (text === undefined) continue;
    if (typeof text !== 'string' || FORBIDDEN_TEXT.test(text)) return false;
    const parsed = parseShellLine(text);
    if (!parsed.ok) return false;
    for (const seg of parsed.segments) {
      if (
        !(await toolBody(
          seg.tokens.map((t) => t.text),
          pkg,
          ctx,
          env,
          depth,
        ))
      )
        return false;
    }
  }
  return true;
}

async function npmCommand(args: string[], ctx: ProjectScriptContext, env: ProjectScriptEnv): Promise<boolean> {
  let name: string | null = null,
    all = false;
  const workspaces: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === 'test' || a === 't') {
      if (name) return false;
      name = 'test';
    } else if (a === 'run' || a === 'run-script') {
      if (name) return false;
      const n = args[++i];
      if (!n || n.startsWith('-')) return false;
      name = n;
    } else if (a === '--workspace' || a === '-w') {
      const v = args[++i];
      if (!v || v.startsWith('-')) return false;
      workspaces.push(v);
    } else if (a.startsWith('--workspace=')) workspaces.push(a.slice('--workspace='.length));
    else if (a === '--workspaces' || a === '-ws') all = true;
    else if (a === '--if-present' || a === '--silent' || a === '-s') continue;
    else return false;
  }
  if (!name || !SAFE_SCRIPT_NAME.test(name)) return false;
  const here = nearestPackage(ctx, env);
  if (!here) return false;
  if (workspaces.length === 0 && !all) return scriptOk(name, here, ctx, env);
  let root = here;
  for (let up = path.dirname(here.dir); isInside(ctx.root, up); up = path.dirname(up)) {
    const p = nearestPackage(ctx, env, up);
    if (!p) break;
    if (p.json.workspaces) root = p;
    if (p.dir === path.resolve(ctx.root)) break;
  }
  const packages = root.json.workspaces ? workspacePackages(root, env) : null;
  if (!packages) return false;
  const targets = all ? packages : workspaces.map((w) => packages.find((p) => p.json.name === w || path.resolve(root.dir, w) === p.dir));
  if (targets.length === 0) return false;
  for (const t of targets) {
    if (!t || !(await scriptOk(name, t, ctx, env))) return false;
  }
  return true;
}

function tscCommand(args: string[], ctx: ProjectScriptContext, env: ProjectScriptEnv): boolean {
  let noEmit = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--noEmit') noEmit = true;
    else if (a === '-p' || a === '--project') {
      const v = args[++i];
      if (!v || !safePathArg(v)) return false;
    } else if (a === '--pretty' || a === '--pretty=false' || a === '--skipLibCheck') continue;
    else return false;
  }
  if (!noEmit) return false;
  for (let dir = path.resolve(ctx.cwd); isInside(ctx.root, dir); dir = path.dirname(dir)) {
    if (env.isFile(path.join(dir, 'node_modules', '.bin', 'tsc'))) return true;
    if (path.dirname(dir) === dir) break;
  }
  return false;
}

export async function isVerifiedProjectScript(
  seg: ShellSegment,
  ctx: ProjectScriptContext,
  env: ProjectScriptEnv = systemProjectScriptEnv,
): Promise<boolean> {
  if (seg.tokens.some((t) => t.glob) || !isInside(ctx.root, ctx.cwd)) return false;
  const [bin, ...args] = seg.tokens.map((t) => t.text);
  if (!bin) return false;
  if (bin === 'npm') return npmCommand(args, ctx, env);
  if (bin === 'npx') {
    const rest = args[0] === '--no-install' || args[0] === '--no' ? args.slice(1) : args;
    return rest[0] === 'tsc' && tscCommand(rest.slice(1), ctx, env);
  }
  if (bin === 'tsc') return tscCommand(args, ctx, env);
  if (bin === 'node' && args.includes('--test')) return isSafeNodeTest(args);
  return false;
}

const segmentKey = (seg: ShellSegment): string => `${seg.tokens.map((t) => (t.glob ? `*${t.text}` : t.text)).join('\0')}`;

export async function preverifyProjectScripts(
  command: string,
  ctx: ProjectScriptContext,
  env: ProjectScriptEnv = systemProjectScriptEnv,
): Promise<(seg: ShellSegment) => boolean> {
  const parsed = parseShellLine(command, { cwd: ctx.cwd });
  if (!parsed.ok) return () => false;
  const verified = new Set<string>();
  for (const seg of parsed.segments) {
    if (await isVerifiedProjectScript(seg, ctx, env)) verified.add(segmentKey(seg));
  }
  return (seg) => verified.has(segmentKey(seg));
}
