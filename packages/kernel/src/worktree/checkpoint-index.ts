import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sha256 } from '../util/ids';
import { gitEnv, gitExec, gitOrThrow } from './git';

const MAX_INDEXES = 16;
const INDEX_IDLE_MS = 24 * 60 * 60 * 1000;
const CACHE_DIR = 'swarmide-checkpoint-indexes';
const CACHE_ENTRY = /^[0-9a-f]{64}$/;
const INDEX_CONFIG = [
  '-c',
  'core.splitIndex=false',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.untrackedCache=false',
  '-c',
  'core.ignoreStat=false',
  '-c',
  'core.trustctime=true',
  '-c',
  'core.checkStat=default',
];

function checkpointIndexEnv(index: string): NodeJS.ProcessEnv {
  return { ...gitEnv(), GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: '0' };
}

export async function withIsolatedIndex<T>(fn: (env: NodeJS.ProcessEnv, index: string) => Promise<T>): Promise<T> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'swarmide-checkpoint-'));
  const index = path.join(directory, 'index');
  try {
    return await fn(checkpointIndexEnv(index), index);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

export function indexGit(dir: string, env: NodeJS.ProcessEnv, args: string[]): Promise<string> {
  return gitOrThrow(dir, [...INDEX_CONFIG, ...args], undefined, { env });
}

async function statSignature(file: string): Promise<string> {
  try {
    const info = await fs.stat(file, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
}

// Settings that change how `git add` stores working files. Only these fixed,
// non-secret keys are read; the full config can hold URLs and auth data.
const CONVERSION_KEYS =
  '^(core\\.(autocrlf|eol|safecrlf|filemode|symlinks|ignorecase|precomposeunicode|attributesfile' +
  '|checkroundtripencoding|bigfilethreshold|sparsecheckout|sparsecheckoutcone)|index\\.sparse)$';
const FILTER_KEYS = '^filter\\..+\\.(clean|process)$';

/** Exit status of a Git command whose output is discarded unread. */
function gitStatusOnly(dir: string, args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: dir, env: gitEnv(), stdio: 'ignore' });
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? -1));
  });
}

async function configFingerprint(dir: string): Promise<string | null> {
  // A custom clean filter can depend on inputs outside Git's configuration.
  const filters = await gitStatusOnly(dir, ['config', '--includes', '--get-regexp', FILTER_KEYS]);
  if (filters === 0) return null;
  if (filters !== 1) throw new Error('无法读取 Git 过滤器配置');
  const settings = await gitExec(dir, ['config', '--includes', '--null', '--get-regexp', CONVERSION_KEYS]);
  if (settings.code !== 0 && settings.code !== 1) throw new Error('无法读取 Git 配置');
  return settings.code === 0 ? settings.stdout : '';
}

async function fingerprint(dir: string, commonDir: string, attributeDirs: string[]): Promise<string | null> {
  const config = await configFingerprint(dir);
  if (config === null) return null;
  const [global, system] = await Promise.all([gitOrThrow(dir, ['var', 'GIT_ATTR_GLOBAL']), gitOrThrow(dir, ['var', 'GIT_ATTR_SYSTEM'])]);
  const paths = [
    path.join(commonDir, 'info', 'attributes'),
    ...global
      .trimEnd()
      .split('\n')
      .filter(Boolean)
      .map((file) => path.resolve(dir, file)),
    ...system
      .trimEnd()
      .split('\n')
      .filter(Boolean)
      .map((file) => path.resolve(dir, file)),
    ...attributeDirs.map((folder) => path.join(dir, folder, '.gitattributes')),
  ];
  // Limit filesystem fan-out on repositories with many directories.
  const stamps: string[] = [];
  for (let offset = 0; offset < paths.length; offset += 64) {
    stamps.push(...(await Promise.all(paths.slice(offset, offset + 64).map(statSignature))));
  }
  return sha256(JSON.stringify([config, paths, stamps]));
}

interface CacheMetadata {
  indexTree: string;
  fingerprint: string;
  attributeDirs: string[];
}

async function readMetadata(file: string): Promise<CacheMetadata | null> {
  try {
    const meta = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<CacheMetadata>;
    if (
      typeof meta.indexTree === 'string' &&
      typeof meta.fingerprint === 'string' &&
      Array.isArray(meta.attributeDirs) &&
      meta.attributeDirs.every((dir) => typeof dir === 'string' && !path.isAbsolute(dir) && dir.split('/').every((part) => part !== '..'))
    )
      return meta as CacheMetadata;
  } catch {
    /* old, interrupted, or missing cache */
  }
  return null;
}

async function prune(root: string, current: string): Promise<void> {
  const entries = await fs.readdir(root, { withFileTypes: true });
  const slots = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && CACHE_ENTRY.test(entry.name) && entry.name !== current)
      .map(async (entry) => {
        const file = path.join(root, entry.name);
        const age = Date.now() - (await fs.stat(file)).mtimeMs;
        return { file, age };
      }),
  );
  slots.sort((a, b) => a.age - b.age);
  await Promise.all(
    slots
      .filter((slot, i) => i >= MAX_INDEXES - 1 || slot.age > INDEX_IDLE_MS)
      .map((slot) => fs.rm(slot.file, { recursive: true, force: true })),
  );
}

async function prepareCache(dir: string, commonDir: string, indexTree: string) {
  const root = path.join(commonDir, CACHE_DIR);
  const key = sha256(dir);
  const directory = path.join(root, key);
  await fs.mkdir(root, { mode: 0o700, recursive: true });
  if (!(await fs.lstat(root)).isDirectory()) return null;
  await fs.mkdir(directory, { mode: 0o700, recursive: true });
  if (!(await fs.lstat(directory)).isDirectory()) return null;
  const index = path.join(directory, 'index');
  const metaPath = path.join(directory, 'meta.json');
  const previous = await readMetadata(metaPath);
  const expired = Date.now() - (await fs.stat(directory)).mtimeMs > INDEX_IDLE_MS;
  const sameTree = !expired && previous?.indexTree === indexTree;
  const attributeDirs = sameTree
    ? previous.attributeDirs
    : ['', ...(await gitOrThrow(dir, ['ls-tree', '-r', '-d', '--name-only', '-z', indexTree])).split('\0').filter(Boolean)];
  const stamp = await fingerprint(dir, commonDir, attributeDirs).catch(() => null);
  const existingIndex = await fs.lstat(index).catch(() => null);
  const reuse = sameTree && stamp !== null && previous.fingerprint === stamp && existingIndex?.isFile();
  const env = checkpointIndexEnv(index);

  // Clear the validity marker before updating the index. A killed capture
  // cannot pair its incomplete index with metadata from an earlier capture.
  await fs.rm(metaPath, { force: true });
  await fs.rm(`${index}.lock`, { force: true });
  if (!reuse) {
    await fs.rm(index, { force: true });
    await indexGit(dir, env, ['read-tree', indexTree]);
  }
  return { root, key, directory, metaPath, env, stamp, attributeDirs };
}

/** Reuses stat data only while staged path membership and conversion rules agree. */
export async function withCaptureIndex<T>(
  dir: string,
  commonDir: string,
  indexTree: string,
  capture: (env: NodeJS.ProcessEnv) => Promise<{ result: T; lostTrackedPaths: boolean }>,
): Promise<T> {
  const cache = await prepareCache(dir, commonDir, indexTree).catch(() => null);
  if (!cache)
    return withIsolatedIndex(async (env) => {
      await indexGit(dir, env, ['read-tree', indexTree]);
      return (await capture(env)).result;
    });

  const { root, key, directory, metaPath, env, stamp, attributeDirs } = cache;
  let saved = false;
  try {
    const { result, lostTrackedPaths } = await capture(env);
    if (stamp !== null && !lostTrackedPaths) {
      const metadata: CacheMetadata = { indexTree, attributeDirs, fingerprint: stamp };
      saved = await fs.writeFile(metaPath, JSON.stringify(metadata), { flag: 'wx', mode: 0o600 }).then(
        () => true,
        () => false,
      );
    }
    return result;
  } finally {
    if (!saved) await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined);
    await prune(root, key).catch(() => undefined);
  }
}
