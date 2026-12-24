import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_LARGE_FILE_THRESHOLD_BYTES,
  type AbsPath,
  type GitInitApplyResult,
  type GitInitBlockCode,
  type GitInitPreviewResult,
  type TaskId,
} from '@swarmide/shared';
import { KernelError } from '../errors';
import { gitExec, type GitResult } from './git';
import {
  checkDirectorySafety,
  isExcludedCredentialPath,
  readExistingGitignore,
  scanProjectDirectory,
  type ScanOptions,
} from './git-init-scan';

export type GitInitRunner = (cwd: string, args: string[], timeoutMs?: number) => Promise<GitResult>;

export interface GitInitOptions extends ScanOptions {
  homeDir?: string;
  gitRunner?: GitInitRunner;
  /** Optional check returning a human-readable reason if a live task has an active writer/turn in this directory. */
  activeWriterBlocker?: (realDir: AbsPath) => string | null;
}

const FALLBACK_GIT_NAME = 'SwarmIDE';
const FALLBACK_GIT_EMAIL = 'swarmide@local';

function blockedPreview(
  code: GitInitBlockCode,
  reason: string,
  state: GitInitPreviewResult['state'] = 'blocked',
  threshold = DEFAULT_LARGE_FILE_THRESHOLD_BYTES,
): GitInitPreviewResult {
  return {
    state,
    canEnable: false,
    blockedCode: code,
    blockedReason: reason,
    largeFileThresholdBytes: threshold,
    includedFileCount: 0,
    includedTotalBytes: 0,
    emptyInitialCommit: false,
    scanTruncated: false,
    excludedCredentials: [],
    excludedArtifacts: [],
    largeFiles: [],
    nestedRepos: [],
    hasExistingGitignore: false,
    suggestedGitignoreEntries: [],
    usesFallbackIdentity: false,
    notes: [],
    previewToken: '',
  };
}

async function detectRepoState(
  realDir: string,
  runGit: GitInitRunner,
): Promise<
  | { kind: 'not_git' }
  | { kind: 'unborn_repo' }
  | { kind: 'blocked'; state: GitInitPreviewResult['state']; code: GitInitBlockCode; reason: string }
> {
  const top = await runGit(realDir, ['rev-parse', '--show-toplevel']);
  if (top.enoent) {
    return { kind: 'blocked', state: 'blocked', code: 'git_missing', reason: '未找到 git 命令，请先安装 Git 后重试' };
  }
  if (top.code === 0) {
    const topReal = fs.realpathSync(top.stdout.trim());
    if (topReal !== realDir) {
      return {
        kind: 'blocked',
        state: 'blocked',
        code: 'inside_parent_repo',
        reason: `当前目录位于父 Git 仓库（${topReal}）内部，不能在其中嵌套初始化新的仓库`,
      };
    }
    const head = await runGit(realDir, ['rev-parse', '--verify', 'HEAD']);
    if (head.code === 0) {
      return {
        kind: 'blocked',
        state: 'ready_repo',
        code: 'already_ready',
        reason: '该目录已是包含提交历史的 Git 仓库，无需重复启用',
      };
    }
    return { kind: 'unborn_repo' };
  }
  const detail = (top.stderr || top.stdout).trim();
  if (/not a git repository/i.test(detail)) return { kind: 'not_git' };
  return { kind: 'blocked', state: 'blocked', code: 'git_missing', reason: `无法检测 Git 仓库状态：${detail || `git exit ${top.code}`}` };
}

async function resolveGitIdentity(realDir: string, runGit: GitInitRunner): Promise<{ name: string | null; email: string | null }> {
  const [nameRes, emailRes] = await Promise.all([
    runGit(realDir, ['config', '--get', 'user.name']),
    runGit(realDir, ['config', '--get', 'user.email']),
  ]);
  const name = nameRes.code === 0 ? nameRes.stdout.trim() : '';
  const email = emailRes.code === 0 ? emailRes.stdout.trim() : '';
  return { name: name || null, email: email || null };
}

export async function previewGitInit(projectDir: AbsPath, opts: GitInitOptions = {}): Promise<GitInitPreviewResult> {
  const threshold = opts.largeFileThresholdBytes ?? DEFAULT_LARGE_FILE_THRESHOLD_BYTES;
  const safety = checkDirectorySafety(projectDir, opts.homeDir);
  if (!safety.ok) return blockedPreview(safety.code, safety.reason, 'blocked', threshold);

  const runGit = opts.gitRunner ?? gitExec;
  const repoState = await detectRepoState(safety.realDir, runGit);
  if (repoState.kind === 'blocked') return blockedPreview(repoState.code, repoState.reason, repoState.state, threshold);

  const writerBlock = opts.activeWriterBlocker?.(safety.realDir as AbsPath) ?? null;
  if (writerBlock) return blockedPreview('active_writer', writerBlock, 'blocked', threshold);

  const [scan, identity] = await Promise.all([
    Promise.resolve(scanProjectDirectory(safety.realDir, repoState.kind, opts)),
    resolveGitIdentity(safety.realDir, runGit),
  ]);

  const usesFallbackIdentity = !identity.name || !identity.email;
  const notes: string[] = [
    '凭证与密钥文件（如 .env、.npmrc、.ssh/、*.pem、*.key 等）一律排除，不会进入初始提交；.env.example / .env.sample / .env.template / .env.dist 等安全模板会保留并纳入提交。',
  ];
  if (scan.nestedRepos.length > 0) {
    notes.push('检测到嵌套 Git 仓库：它们会被写入 .gitignore 并从初始提交中排除，不会作为子模块指针提交。');
  }
  if (usesFallbackIdentity) {
    notes.push('当前环境未配置完整 Git 提交身份，本次初始提交将临时使用一次性身份，不会修改全局或仓库的 Git 配置。');
  }

  const willCreateGitignore = !scan.hasExistingGitignore && scan.suggestedGitignoreEntries.length > 0;
  const emptyInitialCommit = scan.includedFileCount === 0 && !willCreateGitignore && !scan.scanTruncated;
  const truncatedReason = scan.scanTruncated
    ? `${scan.scanTruncatedReason ?? '目录内容超过扫描上限'}；为避免提交未检查的文件或凭证，当前无法直接启用 Git。请先清理无用文件或将大型目录写入 .gitignore 后重试`
    : undefined;

  return {
    state: repoState.kind,
    canEnable: !scan.scanTruncated,
    ...(scan.scanTruncated ? { blockedCode: 'scan_truncated' as const, blockedReason: truncatedReason } : {}),
    largeFileThresholdBytes: threshold,
    includedFileCount: scan.includedFileCount,
    includedTotalBytes: scan.includedTotalBytes,
    emptyInitialCommit,
    scanTruncated: scan.scanTruncated,
    ...(scan.scanTruncatedReason ? { scanTruncatedReason: scan.scanTruncatedReason } : {}),
    excludedCredentials: scan.excludedCredentials,
    excludedArtifacts: scan.excludedArtifacts,
    largeFiles: scan.largeFiles,
    nestedRepos: scan.nestedRepos,
    hasExistingGitignore: scan.hasExistingGitignore,
    suggestedGitignoreEntries: scan.suggestedGitignoreEntries,
    usesFallbackIdentity,
    notes,
    previewToken: scan.scanTruncated ? '' : scan.fingerprintHash,
  };
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function lstatBigIntOrNull(p: string): fs.BigIntStats | null {
  try {
    return fs.lstatSync(p, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

interface WrittenGitignoreSnapshot {
  bytes: Buffer;
  dev: bigint;
  ino: bigint;
}

function appendGitignoreEntries(filePath: string, before: Buffer | null, entries: readonly string[]): WrittenGitignoreSnapshot | null {
  if (entries.length === 0) return null;
  const block = entries.join('\n') + '\n';
  let written: Buffer;
  if (before === null) {
    written = Buffer.from(block, 'utf8');
    // O_CREAT | O_EXCL refuses to follow any symlink (including a dangling symlink).
    fs.writeFileSync(filePath, written, { flag: 'wx' });
  } else {
    const st = lstatOrNull(filePath);
    if (st?.isSymbolicLink()) {
      throw new KernelError('conflict', '.gitignore 是符号链接，已拒绝修改');
    }
    const needsLeadingNewline = before.length > 0 && before[before.length - 1] !== 0x0a;
    const prefix = needsLeadingNewline ? '\n' : '';
    written = Buffer.concat([before, Buffer.from(prefix + block, 'utf8')]);
    fs.writeFileSync(filePath, written);
  }
  const afterStat = fs.lstatSync(filePath, { bigint: true });
  return { bytes: written, dev: afterStat.dev, ino: afterStat.ino };
}

async function runOrThrow(runGit: GitInitRunner, cwd: string, args: string[], label: string): Promise<string> {
  const res = await runGit(cwd, args, 60_000);
  if (res.enoent) throw new KernelError('internal', '未找到 git 命令，请先安装 Git 后重试');
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout).trim();
    throw new KernelError('conflict', `${label}失败：${detail || `git exit ${res.code}`}`);
  }
  return res.stdout;
}

export interface GitInitApplyCallbacks {
  afterCommit?: (realDir: AbsPath) => Promise<TaskId[]>;
}

export async function applyGitInit(
  projectDir: AbsPath,
  params: { previewToken: string; includeLargeFiles?: string[] },
  opts: GitInitOptions = {},
  callbacks: GitInitApplyCallbacks = {},
): Promise<GitInitApplyResult> {
  const safety = checkDirectorySafety(projectDir, opts.homeDir);
  if (!safety.ok) throw new KernelError('conflict', safety.reason);
  const { realDir } = safety;

  const runGit = opts.gitRunner ?? gitExec;
  const repoState = await detectRepoState(realDir, runGit);
  if (repoState.kind === 'blocked') throw new KernelError('conflict', repoState.reason);

  const writerBlock = opts.activeWriterBlocker?.(realDir as AbsPath) ?? null;
  if (writerBlock) throw new KernelError('conflict', writerBlock);

  const scan = scanProjectDirectory(realDir, repoState.kind, opts);
  if (scan.scanTruncated) {
    throw new KernelError(
      'conflict',
      `${scan.scanTruncatedReason ?? '目录内容超过扫描上限'}；为避免提交未检查的文件或凭证，已拒绝执行初始化`,
    );
  }
  if (scan.fingerprintHash !== params.previewToken) {
    throw new KernelError('conflict', '目录内容在预检后已发生变化，请重新预检并确认后再启用 Git');
  }

  const knownLargePaths = new Set(scan.largeFiles.map((f) => f.path));
  const includedLargeSet = new Set((params.includeLargeFiles ?? []).filter((p) => knownLargePaths.has(p) && !isExcludedCredentialPath(p)));
  const excludedLargeSet = new Set(scan.largeFiles.map((f) => f.path).filter((p) => !includedLargeSet.has(p)));

  const existingGitignore = readExistingGitignore(realDir);
  const addedGitignoreEntries = [...scan.suggestedGitignoreEntries];
  for (const largePath of excludedLargeSet) {
    const rule = `/${largePath}`;
    if (!existingGitignore.existingRules.has(rule) && !addedGitignoreEntries.includes(rule)) {
      addedGitignoreEntries.push(rule);
    }
  }

  const gitDirPath = path.join(realDir, '.git');
  const gitignorePath = path.join(realDir, '.gitignore');
  const gitIndexPath = path.join(gitDirPath, 'index');
  const gitDirStat = lstatOrNull(gitDirPath);
  const gitignoreStat = lstatOrNull(gitignorePath);
  if (gitignoreStat?.isSymbolicLink()) {
    throw new KernelError('conflict', '.gitignore 是符号链接，为避免改写项目外文件或损坏原链接，已拒绝自动修改');
  }
  const existedGitDir = gitDirStat !== null;
  const gitignoreBefore = gitignoreStat?.isFile() ? fs.readFileSync(gitignorePath) : null;
  const gitIndexBefore = existedGitDir && fs.existsSync(gitIndexPath) ? fs.readFileSync(gitIndexPath) : null;

  let gitignoreModified = false;
  let gitignoreCreatedByUs = false;
  let gitignoreWritten: WrittenGitignoreSnapshot | null = null;
  let initializedGit = false;
  let indexTouched = false;

  const rollback = (): { gitignorePreserved: boolean } => {
    let gitignorePreserved = false;
    try {
      if (gitignoreModified && gitignoreWritten) {
        const cur = lstatBigIntOrNull(gitignorePath);
        const matchesOurWrite =
          cur !== null &&
          cur.isFile() &&
          cur.dev === gitignoreWritten.dev &&
          cur.ino === gitignoreWritten.ino &&
          fs.readFileSync(gitignorePath).equals(gitignoreWritten.bytes);
        if (!matchesOurWrite) {
          gitignorePreserved = true;
        } else if (gitignoreCreatedByUs) {
          fs.rmSync(gitignorePath, { force: true });
        } else if (gitignoreBefore !== null) {
          fs.writeFileSync(gitignorePath, gitignoreBefore);
        }
      }
    } catch {
      gitignorePreserved = true;
    }
    try {
      if (!existedGitDir && initializedGit) {
        fs.rmSync(gitDirPath, { recursive: true, force: true });
      } else if (existedGitDir && indexTouched) {
        if (gitIndexBefore === null) fs.rmSync(gitIndexPath, { force: true });
        else fs.writeFileSync(gitIndexPath, gitIndexBefore);
      }
    } catch {
      /* best-effort rollback */
    }
    return { gitignorePreserved };
  };

  let commitSha: string;
  let branch: string;
  let emptyCommit = false;

  try {
    if (!existedGitDir) {
      await runOrThrow(runGit, realDir, ['init', '--template='], '初始化 Git 仓库');
      initializedGit = true;
    } else if (fs.existsSync(gitIndexPath)) {
      // Clear any pre-staged entries (such as credentials) before staging cleanly.
      fs.rmSync(gitIndexPath, { force: true });
      indexTouched = true;
    }

    if (addedGitignoreEntries.length > 0) {
      gitignoreWritten = appendGitignoreEntries(gitignorePath, gitignoreBefore, addedGitignoreEntries);
      gitignoreModified = gitignoreWritten !== null;
      gitignoreCreatedByUs = gitignoreBefore === null && gitignoreModified;
    }

    const identity = await resolveGitIdentity(realDir, runGit);

    await runOrThrow(runGit, realDir, ['-c', 'core.hooksPath=/dev/null', 'add', '-A', '--', '.'], '暂存初始文件');
    indexTouched = true;

    // Defense-in-depth + allowlist verification:
    // 1. Strip credentials, nested repo gitlinks (160000), and un-opted-in large files.
    // 2. Reject and roll back if Git staged any path outside the previewed allowlist (e.g. complex .gitignore negations).
    const stagedRaw = await runOrThrow(runGit, realDir, ['ls-files', '--stage', '-z'], '检查暂存区');
    const nestedSet = new Set(scan.nestedRepos.map((n) => n.path));
    const allowedStagedPaths = new Set<string>(['.gitignore', ...scan.includedPaths, ...includedLargeSet]);
    const threshold = opts.largeFileThresholdBytes ?? DEFAULT_LARGE_FILE_THRESHOLD_BYTES;
    const forbiddenStaged: string[] = [];
    const unexpectedStaged: string[] = [];
    for (const entry of stagedRaw.split('\0').filter(Boolean)) {
      const tabIdx = entry.indexOf('\t');
      if (tabIdx < 0) continue;
      const mode = entry.slice(0, entry.indexOf(' '));
      const rel = entry.slice(tabIdx + 1);
      const st = lstatOrNull(path.join(realDir, rel));
      const exceedsThreshold = st?.isFile() && st.size > threshold && !includedLargeSet.has(rel);
      if (mode === '160000' || nestedSet.has(rel) || isExcludedCredentialPath(rel) || excludedLargeSet.has(rel) || exceedsThreshold) {
        forbiddenStaged.push(rel);
      } else if (!allowedStagedPaths.has(rel)) {
        unexpectedStaged.push(rel);
      }
    }
    if (unexpectedStaged.length > 0) {
      throw new KernelError(
        'conflict',
        `暂存阶段发现预检未覆盖的文件（如 ${unexpectedStaged.slice(0, 3).join('、')}），已中止初始提交并恢复原状，请检查 .gitignore 后重试`,
      );
    }
    for (let i = 0; i < forbiddenStaged.length; i += 100) {
      await runOrThrow(
        runGit,
        realDir,
        ['rm', '--cached', '-r', '-f', '--quiet', '--', ...forbiddenStaged.slice(i, i + 100)],
        '排除敏感或受限文件',
      );
    }

    const remainingStaged =
      forbiddenStaged.length > 0 ? await runOrThrow(runGit, realDir, ['ls-files', '--cached', '-z'], '检查暂存区') : stagedRaw;
    emptyCommit = remainingStaged.split('\0').filter(Boolean).length === 0;

    const commitArgs = ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false'];
    if (!identity.name) commitArgs.push('-c', `user.name=${FALLBACK_GIT_NAME}`);
    if (!identity.email) commitArgs.push('-c', `user.email=${FALLBACK_GIT_EMAIL}`);
    commitArgs.push('commit', '--no-verify');
    if (emptyCommit) commitArgs.push('--allow-empty');
    commitArgs.push('-m', 'Initial commit');

    await runOrThrow(runGit, realDir, commitArgs, '创建初始提交');

    commitSha = (await runOrThrow(runGit, realDir, ['rev-parse', 'HEAD'], '读取初始提交')).trim();
    const branchRes = await runGit(realDir, ['symbolic-ref', '--short', 'HEAD']);
    branch = branchRes.code === 0 && branchRes.stdout.trim() ? branchRes.stdout.trim() : 'HEAD';
  } catch (err) {
    const { gitignorePreserved } = rollback();
    if (gitignorePreserved) {
      const baseMsg = (err instanceof Error ? err.message : String(err)).replace(/并恢复原状|，已恢复原状/g, '');
      throw new KernelError(
        err instanceof KernelError ? err.code : 'conflict',
        `${baseMsg}；.gitignore 在执行期间被外部修改，已保留现状未回滚`,
      );
    }
    throw err;
  }

  const recoveredTaskIds = callbacks.afterCommit ? await callbacks.afterCommit(realDir as AbsPath) : [];
  return {
    branch,
    commitSha,
    emptyCommit,
    gitignoreUpdated: gitignoreModified,
    addedGitignoreEntries,
    recoveredTaskIds,
  };
}
