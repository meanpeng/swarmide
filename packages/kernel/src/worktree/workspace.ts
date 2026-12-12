import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AbsPath, GitStatusFile, GitWorkspaceStatus, SlashCommandItem, WorkspaceFileEntry } from '@swarmide/shared';
import { KernelError } from '../errors';
import { gitExec as git, gitOrThrow, type GitResult } from './git';

const HASH_CHUNK_BYTES = 64 * 1024;

export function hashWorkingTreeFile(absPath: string): string {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(absPath);
  } catch {
    return 'missing';
  }
  if (st.isSymbolicLink()) {
    try {
      return `symlink:${fs.readlinkSync(absPath)}`;
    } catch {
      return 'symlink:unreadable';
    }
  }
  if (st.isDirectory()) return `dir:${Math.trunc(st.mtimeMs)}`;
  if (!st.isFile()) return `other:${st.mode}:${st.size}:${Math.trunc(st.mtimeMs)}`;
  const h = crypto.createHash('sha256');
  if (st.size <= HASH_CHUNK_BYTES) {
    h.update(fs.readFileSync(absPath));
  } else {
    const fd = fs.openSync(absPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
      for (;;) {
        const n = fs.readSync(fd, buf, 0, HASH_CHUNK_BYTES, null);
        if (n <= 0) break;
        h.update(n === HASH_CHUNK_BYTES ? buf : buf.subarray(0, n));
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  const execBit = (st.mode & 0o111) !== 0 ? 'x' : 'r';
  return `file:${execBit}:${st.size}:${h.digest('hex')}`;
}

type GitRunner = (cwd: string, args: string[]) => Promise<GitResult>;

async function inspectWorkspaceFile(
  root: string,
  relPath: string,
  precomputed?: { headSha?: string | null; statusCode?: string },
  runGit: GitRunner = git,
): Promise<{ fingerprint: string; tracked: boolean }> {
  const absPath = assertSafePathInside(root, relPath);
  const headSha =
    precomputed && 'headSha' in precomputed
      ? (precomputed.headSha ?? 'no-head')
      : (await runGit(root, ['rev-parse', 'HEAD'])).stdout.trim() || 'no-head';

  let statusCode = precomputed?.statusCode;
  if (statusCode === undefined) {
    const stRes = await runGit(root, ['status', '--porcelain=v1', '-uall', '-z', '--', relPath]);
    const entry = stRes.code === 0 ? stRes.stdout.split('\0').find((t) => t.length >= 4 && t.slice(3) === relPath) : undefined;
    statusCode = entry ? entry.slice(0, 2) : 'clean';
  }

  const idxRes = await runGit(root, ['ls-files', '-s', '--', relPath]);
  const indexEntry = idxRes.code === 0 ? idxRes.stdout.trim() : '';
  // Compute working-tree content digest synchronously AFTER all Git subprocesses complete
  // so no await separates content verification from subsequent untracked deletion / checkout.
  const worktreeDigest = hashWorkingTreeFile(absPath);

  const hash = crypto
    .createHash('sha256')
    .update(JSON.stringify([headSha, statusCode, indexEntry, worktreeDigest]))
    .digest('hex')
    .slice(0, 32);
  return { fingerprint: `fp_${hash}`, tracked: indexEntry.length > 0 };
}

/**
 * Compute a deterministic fingerprint for a single file in a Git workspace based on
 * HEAD, porcelain XY status, index blob entry, and full working-tree content.
 */
async function computeWorkspaceFileFingerprint(
  projectDir: AbsPath,
  relPath: string,
  precomputed?: { headSha?: string | null; statusCode?: string },
): Promise<string> {
  return (await inspectWorkspaceFile(path.resolve(projectDir), relPath, precomputed)).fingerprint;
}

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.cache',
  'coverage',
  'target',
  '.venv',
  'venv',
  '__pycache__',
  '.turbo',
]);

function assertSafePathInside(rootDir: string, relPath: string): AbsPath {
  const root = path.resolve(rootDir);
  const target = path.resolve(root, relPath);
  if (target === root || !target.startsWith(root + path.sep)) throw new KernelError('bad_request', `非法路径（越出项目目录）: ${relPath}`);
  return target as AbsPath;
}

export async function listWorkspaceFiles(projectDir: AbsPath, limit = 1500): Promise<WorkspaceFileEntry[]> {
  const root = path.resolve(projectDir);
  const cap = Math.min(Math.max(limit, 1), 4000);
  if (!fs.existsSync(root)) return [];
  const gitRes = await git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
  if (gitRes.code === 0 && gitRes.stdout.length > 0) {
    return gitRes.stdout
      .split('\0')
      .filter(Boolean)
      .slice(0, cap)
      .map((rel) => ({ path: rel, absPath: path.join(root, rel) as AbsPath }));
  }
  const out: WorkspaceFileEntry[] = [],
    queue = [''];
  while (queue.length > 0 && out.length < cap) {
    const relDir = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(relDir ? path.join(root, relDir) : root, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (out.length >= cap) break;
      if (ent.name === '.DS_Store') continue;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (!IGNORED_DIRS.has(ent.name) && queue.length < 400) queue.push(rel);
      } else if (ent.isFile()) out.push({ path: rel, absPath: path.join(root, rel) as AbsPath });
    }
  }
  return out;
}

function makeSyntheticUntrackedDiff(relPath: string, absPath: string): { diff: string | null; additions: number | null } {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > 200_000) return { diff: null, additions: null };
    const buf = fs.readFileSync(absPath);
    if (buf.includes(0)) return { diff: null, additions: null };
    const lines = buf.toString('utf8').split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const header = [
      `diff --git a/${relPath} b/${relPath}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${relPath}`,
      `@@ -0,0 +1,${Math.max(lines.length, 1)} @@`,
    ];
    return { diff: [...header, ...lines.map((l) => `+${l}`)].join('\n'), additions: lines.length };
  } catch {
    return { diff: null, additions: null };
  }
}

export async function getGitWorkspaceStatus(projectDir: AbsPath): Promise<GitWorkspaceStatus> {
  const root = path.resolve(projectDir);
  if (!fs.existsSync(root) || (await git(root, ['rev-parse', '--is-inside-work-tree'])).stdout.trim() !== 'true') {
    return { isGitRepo: false, branch: null, headSha: null, files: [], rawDiffStat: '' };
  }
  const [branchRes, headRes, statusRes, statRes] = await Promise.all([
    git(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(root, ['rev-parse', 'HEAD']),
    git(root, ['status', '--porcelain=v1', '-uall', '-z']),
    git(root, ['diff', 'HEAD', '--stat']),
  ]);
  const branch = branchRes.code === 0 ? branchRes.stdout.trim() : null;
  const headSha = headRes.code === 0 ? headRes.stdout.trim() : null;
  const rawDiffStat = statRes.code === 0 ? statRes.stdout.trim() : '';

  const tokens = statusRes.stdout.split('\0').filter(Boolean);
  const parsed: { path: string; status: GitStatusFile['status']; staged: boolean; statusCode: string }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const e = tokens[i]!;
    if (e.length < 4) continue;
    const [x, y] = [e[0]!, e[1]!];
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i++;
    const status: GitStatusFile['status'] =
      x === '?' && y === '?'
        ? 'untracked'
        : x === 'A' || y === 'A'
          ? 'added'
          : x === 'D' || y === 'D'
            ? 'deleted'
            : x === 'R' || y === 'R'
              ? 'renamed'
              : 'modified';
    parsed.push({ path: e.slice(3), status, staged: x !== ' ' && x !== '?', statusCode: `${x}${y}` });
  }

  const files: GitStatusFile[] = await Promise.all(
    parsed.slice(0, 60).map(async (item): Promise<GitStatusFile> => {
      const fingerprint = await computeWorkspaceFileFingerprint(root as AbsPath, item.path, { headSha, statusCode: item.statusCode });
      if (item.status === 'untracked') {
        const syn = makeSyntheticUntrackedDiff(item.path, path.join(root, item.path));
        return {
          path: item.path,
          status: 'untracked',
          staged: false,
          additions: syn.additions,
          deletions: syn.additions !== null ? 0 : null,
          unifiedDiff: syn.diff,
          fingerprint,
        };
      }
      const diffRes = await git(
        root,
        headSha ? ['diff', 'HEAD', '--no-color', '--', item.path] : ['diff', '--cached', '--no-color', '--', item.path],
      );
      const raw = diffRes.code === 0 ? diffRes.stdout.trimEnd() : '';
      if (!raw)
        return {
          path: item.path,
          status: item.status,
          staged: item.staged,
          additions: null,
          deletions: null,
          unifiedDiff: null,
          fingerprint,
        };
      const trimmed = raw.length > 240_000 ? `${raw.slice(0, 240_000)}\n... (diff 已截断)` : raw;
      let additions = 0,
        deletions = 0;
      for (const l of trimmed.split('\n')) {
        if (l.startsWith('+++') || l.startsWith('---')) continue;
        if (l.startsWith('+')) additions++;
        else if (l.startsWith('-')) deletions++;
      }
      return { path: item.path, status: item.status, staged: item.staged, additions, deletions, unifiedDiff: trimmed, fingerprint };
    }),
  );
  return { isGitRepo: true, branch, headSha, files, rawDiffStat };
}

export async function commitWorkspace(
  projectDir: AbsPath,
  message: string,
  paths?: string[],
): Promise<{ sha: string; branch: string | null; summary: string }> {
  const root = path.resolve(projectDir);
  const cleanMsg = message.trim();
  if (!cleanMsg) throw new KernelError('bad_request', '提交说明不能为空');
  if (paths?.length) {
    for (const p of paths) assertSafePathInside(root, p);
    await gitOrThrow(root, ['add', '--', ...paths]);
  } else await gitOrThrow(root, ['add', '-A']);
  if ((await git(root, ['diff', '--cached', '--quiet'])).code === 0) throw new KernelError('conflict', '当前没有可提交的变更');
  await gitOrThrow(root, ['commit', '-m', cleanMsg]);
  const [shaOut, branchOut] = await Promise.all([
    gitOrThrow(root, ['rev-parse', 'HEAD']),
    git(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
  ]);
  const sha = shaOut.trim();
  return { sha, branch: branchOut.code === 0 ? branchOut.stdout.trim() : null, summary: `${sha.slice(0, 7)} ${cleanMsg.split('\n')[0]}` };
}

export async function revertWorkspaceFile(
  projectDir: AbsPath,
  relPath: string,
  expectedFingerprint?: string,
  runGit: GitRunner = git,
): Promise<{ ok: true }> {
  const root = path.resolve(projectDir);
  const absPath = assertSafePathInside(root, relPath);
  let tracked: boolean;
  if (expectedFingerprint !== undefined) {
    const inspected = await inspectWorkspaceFile(root, relPath, undefined, runGit);
    if (inspected.fingerprint !== expectedFingerprint) {
      throw new KernelError('conflict', `文件 ${relPath} 在查看后已发生变化，请刷新状态后重试撤回`, {
        path: relPath,
        expectedFingerprint,
        actualFingerprint: inspected.fingerprint,
      });
    }
    tracked = inspected.tracked;
  } else {
    tracked = (await runGit(root, ['ls-files', '--error-unmatch', '--', relPath])).code === 0;
  }
  if (tracked) await gitOrThrow(root, ['checkout', 'HEAD', '--', relPath]);
  else if (fs.existsSync(absPath)) fs.rmSync(absPath, { recursive: false, force: true });
  return { ok: true };
}

export function listSlashCommands(): SlashCommandItem[] {
  return [
    { name: 'compact', description: '压缩上下文，腾出窗口空间', source: 'builtin', action: 'ui' },
    { name: 'clear', description: '清空会话，从全新上下文开始', source: 'builtin', action: 'ui' },
    { name: 'new', description: '新建任务（⌘N）', source: 'builtin', action: 'ui' },
    { name: 'diff', description: '打开 Diff：查看改动并提交', source: 'builtin', action: 'ui' },
    { name: 'board', description: '打开看板：按进度查看交付', source: 'builtin', action: 'ui' },
    {
      name: 'hire',
      description: '请主控评估分工，提出招聘计划',
      source: 'builtin',
      action: 'prompt',
      promptTemplate: '请评估这个任务的复杂度，按需拆分岗位并用 propose_staffing 提出招聘计划：',
    },
    {
      name: 'review',
      description: '审查未提交改动中的风险与 Bug',
      source: 'builtin',
      action: 'prompt',
      promptTemplate: '请审查当前工作区的所有未提交改动，重点排查逻辑漏洞、边界竞态和遗漏测试，给出具体文件与行号：',
    },
  ];
}
