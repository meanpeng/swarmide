import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LARGE_FILE_THRESHOLD_BYTES,
  isCredentialPath,
  isSafeEnvTemplate,
  type GitInitBlockCode,
  type GitInitExcludedFile,
  type GitInitNestedRepo,
} from '@swarmide/shared';
import { isLocalCredentialPath } from './checkpoints';

const DEFAULT_MAX_SCAN_ENTRIES = 20_000;
const DEFAULT_MAX_SCAN_MS = 3_000;

/** Universal dependency and build artifact directories excluded when actually present. */
const ARTIFACT_DIR_NAMES = new Set([
  'node_modules',
  '.venv',
  'venv',
  'env',
  '.conda',
  '__pycache__',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.vite',
  'coverage',
  '.nyc_output',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'target',
  '.gradle',
]);

const ARTIFACT_FILE_PATTERNS: ReadonlyArray<{ match: (name: string) => boolean; ignoreRule: string }> = [
  { match: (n) => n === '.DS_Store', ignoreRule: '.DS_Store' },
  { match: (n) => n === 'Thumbs.db', ignoreRule: 'Thumbs.db' },
  { match: (n) => n.endsWith('.pyc'), ignoreRule: '*.pyc' },
  { match: (n) => n.endsWith('.pyo'), ignoreRule: '*.pyo' },
];

const EXACT_BLOCKED_DIRS = new Set(['/Users', '/Volumes', '/tmp', '/private', '/private/tmp', '/var', '/private/var', '/opt', '/home']);

const PREFIX_BLOCKED_DIRS = [
  '/System',
  '/Library',
  '/Applications',
  '/usr',
  '/bin',
  '/sbin',
  '/etc',
  '/private/etc',
  '/dev',
  '/proc',
  '/sys',
  '/Cores',
  '/var/db',
  '/var/log',
  '/var/run',
  '/private/var/db',
  '/private/var/log',
  '/private/var/run',
];

/** Reuses the existing credential rules from `@swarmide/shared` and `worktree/checkpoints.ts`. */
export function isExcludedCredentialPath(rel: string): boolean {
  return !isSafeEnvTemplate(rel) && (isCredentialPath(rel) || isLocalCredentialPath(rel));
}

function realpathOrResolve(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export interface DirectorySafetyResult {
  ok: true;
  realDir: string;
}

export interface DirectorySafetyBlocked {
  ok: false;
  code: GitInitBlockCode;
  reason: string;
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export function checkDirectorySafety(projectDir: string, homeDir = os.homedir()): DirectorySafetyResult | DirectorySafetyBlocked {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(projectDir);
  } catch {
    return { ok: false, code: 'not_found', reason: `目录不存在：${projectDir}` };
  }
  if (!stat.isDirectory()) return { ok: false, code: 'not_found', reason: `路径不是目录：${projectDir}` };

  const realDir = fs.realpathSync(projectDir);
  const resolvedInput = path.resolve(projectDir);
  const realHome = realpathOrResolve(homeDir);
  const resolvedHome = path.resolve(homeDir);

  if (realDir === path.parse(realDir).root) {
    return { ok: false, code: 'unsafe_dir', reason: '不能在磁盘根目录初始化 Git 仓库' };
  }
  if (realDir === realHome || resolvedInput === resolvedHome) {
    return { ok: false, code: 'unsafe_dir', reason: '不能在用户主目录初始化 Git 仓库' };
  }
  if (EXACT_BLOCKED_DIRS.has(realDir) || PREFIX_BLOCKED_DIRS.some((p) => realDir === p || realDir.startsWith(p + path.sep))) {
    return { ok: false, code: 'unsafe_dir', reason: `不能在系统目录（${realDir}）初始化 Git 仓库` };
  }

  const gitignorePath = path.join(realDir, '.gitignore');
  const gitignoreStat = lstatOrNull(gitignorePath);
  if (gitignoreStat) {
    if (gitignoreStat.isSymbolicLink()) {
      return {
        ok: false,
        code: 'unsafe_dir',
        reason: '.gitignore 是符号链接，为避免改写项目外文件或损坏原链接，已拒绝自动修改；请先替换为普通文件后再启用 Git',
      };
    }
    if (!gitignoreStat.isFile()) {
      return { ok: false, code: 'unsafe_dir', reason: '.gitignore 不是普通文件，无法安全写入' };
    }
  }

  const gitDir = path.join(realDir, '.git');
  const gitStat = lstatOrNull(gitDir);
  if (gitStat?.isSymbolicLink()) {
    return { ok: false, code: 'unsafe_dir', reason: '.git 是符号链接，无法安全执行自动初始化' };
  }

  try {
    fs.accessSync(realDir, fs.constants.R_OK | fs.constants.W_OK);
    if (gitignoreStat) fs.accessSync(gitignorePath, fs.constants.R_OK | fs.constants.W_OK);
    if (gitStat) fs.accessSync(gitDir, fs.constants.W_OK);
  } catch {
    return { ok: false, code: 'not_writable', reason: `当前目录缺少写入权限，无法初始化 Git：${realDir}` };
  }

  return { ok: true, realDir };
}

export interface GitignoreState {
  exists: boolean;
  existingRules: Set<string>;
  orderedRules: string[];
  hasNegation: boolean;
  rawHash: string;
}

export function readExistingGitignore(realDir: string): GitignoreState {
  const filePath = path.join(realDir, '.gitignore');
  const st = lstatOrNull(filePath);
  if (!st || !st.isFile()) {
    return { exists: false, existingRules: new Set(), orderedRules: [], hasNegation: false, rawHash: 'none' };
  }
  const raw = fs.readFileSync(filePath);
  const existingRules = new Set<string>();
  const orderedRules: string[] = [];
  let hasNegation = false;
  for (const line of raw.toString('utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    existingRules.add(trimmed);
    orderedRules.push(trimmed);
    if (trimmed.startsWith('!')) hasNegation = true;
  }
  return {
    exists: true,
    existingRules,
    orderedRules,
    hasNegation,
    rawHash: crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16),
  };
}

function matchSingleGitignorePattern(rel: string, name: string, isDir: boolean, rawRule: string): boolean {
  const dirOnly = rawRule.endsWith('/');
  if (dirOnly && !isDir) return false;
  const anchored = rawRule.startsWith('/');
  const rule = rawRule.replace(/^\//, '').replace(/\/$/, '');
  if (!rule) return false;
  if (anchored || rule.includes('/')) {
    return rel === rule || path.matchesGlob(rel, rule);
  }
  return name === rule || path.matchesGlob(name, rule);
}

/** Evaluates ordered `.gitignore` rules (last match wins, including `!` negations). */
function matchesGitignore(rel: string, name: string, isDir: boolean, gitignore: GitignoreState): boolean {
  let ignored = false;
  for (const rawRule of gitignore.orderedRules) {
    const negated = rawRule.startsWith('!');
    const pattern = negated ? rawRule.slice(1) : rawRule;
    if (!pattern) continue;
    if (matchSingleGitignorePattern(rel, name, isDir, pattern)) {
      ignored = !negated;
    }
  }
  return ignored;
}

function credentialIgnoreRules(rel: string, name: string): string[] {
  if (name === '.env') return ['.env'];
  if (name.startsWith('.env.')) return ['.env.*', '!.env.example', '!.env.sample', '!.env.template', '!.env.dist'];
  if (!rel.includes('/')) return [name];
  return [`/${rel}`];
}

export interface ScanOptions {
  maxEntries?: number;
  maxDurationMs?: number;
  largeFileThresholdBytes?: number;
  now?: () => number;
}

export interface DirectoryScanResult {
  includedFileCount: number;
  includedTotalBytes: number;
  includedPaths: Set<string>;
  scanTruncated: boolean;
  scanTruncatedReason?: string;
  excludedCredentials: string[];
  excludedArtifacts: string[];
  largeFiles: GitInitExcludedFile[];
  nestedRepos: GitInitNestedRepo[];
  hasExistingGitignore: boolean;
  suggestedGitignoreEntries: string[];
  hasSafeEnvTemplate: boolean;
  fingerprintHash: string;
}

export function scanProjectDirectory(realDir: string, repoState: 'not_git' | 'unborn_repo', opts: ScanOptions = {}): DirectoryScanResult {
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_SCAN_ENTRIES;
  const maxDurationMs = opts.maxDurationMs ?? DEFAULT_MAX_SCAN_MS;
  const largeFileThresholdBytes = opts.largeFileThresholdBytes ?? DEFAULT_LARGE_FILE_THRESHOLD_BYTES;
  const now = opts.now ?? Date.now;
  const startMs = now();

  const gitignore = readExistingGitignore(realDir);
  const suggestedSet = new Set<string>();
  const addSuggestion = (rule: string) => {
    if (!gitignore.existingRules.has(rule)) suggestedSet.add(rule);
  };

  const excludedCredentials: string[] = [];
  const excludedArtifactsSet = new Set<string>();
  const largeFiles: GitInitExcludedFile[] = [];
  const nestedRepos: GitInitNestedRepo[] = [];
  const includedPaths = new Set<string>();
  let includedFileCount = 0;
  let includedTotalBytes = 0;
  let hasSafeEnvTemplate = false;
  let scannedEntries = 0;
  let scanTruncated = false;
  let scanTruncatedReason: string | undefined;

  const hash = crypto.createHash('sha256');
  hash.update(`state:${repoState}\ngitignore:${gitignore.rawHash}\n`);

  const queue: string[] = [''];
  while (queue.length > 0 && !scanTruncated) {
    const relDir = queue.shift()!;
    const absDir = relDir ? path.join(realDir, relDir) : realDir;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const ent of entries) {
      if (relDir === '' && ent.name === '.git') continue;
      scannedEntries += 1;
      if (scannedEntries > maxEntries) {
        scanTruncated = true;
        scanTruncatedReason = `目录条目超过扫描上限（${maxEntries.toLocaleString()} 项），统计数字仅为已扫描部分的下界`;
        break;
      }
      if (scannedEntries % 64 === 0 && now() - startMs > maxDurationMs) {
        scanTruncated = true;
        scanTruncatedReason = `目录扫描超过时间上限（${Math.round(maxDurationMs / 1000)} 秒），统计数字仅为已扫描部分的下界`;
        break;
      }

      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const abs = path.join(realDir, rel);
      let st: fs.BigIntStats;
      try {
        st = fs.lstatSync(abs, { bigint: true });
      } catch {
        continue;
      }

      if (st.isSymbolicLink()) {
        let target = '';
        try {
          target = fs.readlinkSync(abs);
        } catch {
          target = '?';
        }
        hash.update(`L:${rel}:${target}\n`);
        if (isExcludedCredentialPath(rel)) {
          excludedCredentials.push(rel);
          for (const r of credentialIgnoreRules(rel, ent.name)) addSuggestion(r);
          continue;
        }
        if (matchesGitignore(rel, ent.name, false, gitignore)) continue;
        includedFileCount += 1;
        includedTotalBytes += Number(st.size);
        includedPaths.add(rel);
        continue;
      }

      if (st.isDirectory()) {
        if (fs.existsSync(path.join(abs, '.git'))) {
          nestedRepos.push({ path: rel });
          addSuggestion(`${rel}/`);
          hash.update(`N:${rel}\n`);
          continue;
        }
        if (isExcludedCredentialPath(`${rel}/x`)) {
          excludedCredentials.push(`${rel}/`);
          addSuggestion(`${rel}/`);
          hash.update(`CD:${rel}\n`);
          continue;
        }
        if (ARTIFACT_DIR_NAMES.has(ent.name)) {
          excludedArtifactsSet.add(`${rel}/`);
          addSuggestion(relDir === '' ? `${ent.name}/` : `${rel}/`);
          hash.update(`AD:${rel}\n`);
          continue;
        }
        // Never prune a directory when `.gitignore` contains `!` negation rules, as descendants may be re-included by Git.
        if (!gitignore.hasNegation && matchesGitignore(rel, ent.name, true, gitignore)) {
          hash.update(`ID:${rel}\n`);
          continue;
        }
        hash.update(`D:${rel}\n`);
        queue.push(rel);
        continue;
      }

      if (!st.isFile()) continue;

      const sizeNum = Number(st.size);
      const stamp = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;

      if (rel === '.gitignore') {
        includedFileCount += 1;
        includedTotalBytes += sizeNum;
        includedPaths.add(rel);
        hash.update(`G:${stamp}\n`);
        continue;
      }

      const artifactFile = ARTIFACT_FILE_PATTERNS.find((p) => p.match(ent.name));
      if (artifactFile) {
        excludedArtifactsSet.add(artifactFile.ignoreRule);
        addSuggestion(artifactFile.ignoreRule);
        hash.update(`AF:${rel}:${stamp}\n`);
        continue;
      }

      if (isSafeEnvTemplate(rel)) hasSafeEnvTemplate = true;

      if (isExcludedCredentialPath(rel)) {
        excludedCredentials.push(rel);
        for (const r of credentialIgnoreRules(rel, ent.name)) addSuggestion(r);
        hash.update(`CF:${rel}:${stamp}\n`);
        continue;
      }

      if (matchesGitignore(rel, ent.name, false, gitignore)) {
        hash.update(`IF:${rel}:${stamp}\n`);
        continue;
      }

      if (sizeNum > largeFileThresholdBytes) {
        largeFiles.push({ path: rel, sizeBytes: sizeNum });
        hash.update(`LF:${rel}:${stamp}\n`);
        continue;
      }

      includedFileCount += 1;
      includedTotalBytes += sizeNum;
      includedPaths.add(rel);
      hash.update(`F:${rel}:${stamp}\n`);
    }
  }

  hash.update(`truncated:${scanTruncated}\n`);
  return {
    includedFileCount,
    includedTotalBytes,
    includedPaths,
    scanTruncated,
    ...(scanTruncatedReason ? { scanTruncatedReason } : {}),
    excludedCredentials,
    excludedArtifacts: [...excludedArtifactsSet],
    largeFiles,
    nestedRepos,
    hasExistingGitignore: gitignore.exists,
    suggestedGitignoreEntries: [...suggestedSet],
    hasSafeEnvTemplate,
    fingerprintHash: `gitinit_${hash.digest('hex').slice(0, 32)}`,
  };
}
