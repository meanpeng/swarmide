/**
 * Git remote operations: push, PR creation and CI checks via the local `gh` CLI.
 * Never reads or stores credentials: git / gh use whatever the user already configured. Everything here is only
 * reachable from explicit user RPC calls (git/push, git/prCreate, git/checks); nothing runs automatically.
 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import type { AbsPath, GitCheckBucket, GitCheckItem, GitChecksResult, GitPrCreateResult, GitPushResult } from '@swarmide/shared';
import { augmentedPath } from '../adapters/bins';
import { KernelError } from '../errors';
import { gitEnv, gitExec, type GitResult } from './git';

export type GhRunner = (cwd: string, args: string[], timeoutMs?: number) => Promise<GitResult>;

export const runGh: GhRunner = (cwd, args, timeoutMs = 60_000) => new Promise((resolve) => {
  const env: NodeJS.ProcessEnv = { ...gitEnv(), GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' };
  env.PATH = augmentedPath(env);
  execFile('gh', args, { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env }, (err, stdout, stderr) => {
    const enoent = (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
    const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
    resolve({ code, stdout: String(stdout), stderr: String(stderr), ...(enoent ? { enoent: true } : {}) });
  });
});

/** Strip credential-looking material from CLI output before it reaches the UI. */
export function redact(text: string): string {
  return text
    .replace(/(\w+:\/\/)[^/@\s]+@/g, '$1***@')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '***')
    .replace(/\b(Bearer|token)[ =]+[A-Za-z0-9._~+/-]{12,}/gi, '$1 ***');
}

const REMOTE_NAME = /^[A-Za-z0-9._-]+$/;

/** Full ref of the checked-out branch (`refs/heads/<name>`), never the possibly-disambiguated `--short` form. */
async function currentBranchRef(root: string): Promise<{ ref: string; name: string } | null> {
  const r = await gitExec(root, ['symbolic-ref', 'HEAD']);
  const ref = r.stdout.trim();
  if (r.code !== 0 || !ref.startsWith('refs/heads/')) return null;
  return { ref, name: ref.slice('refs/heads/'.length) };
}

export async function gitPush(projectDir: AbsPath, remoteArg?: string): Promise<GitPushResult> {
  const root = path.resolve(projectDir);
  const remote = remoteArg ?? 'origin';
  if (!REMOTE_NAME.test(remote) || remote.startsWith('-')) throw new KernelError('bad_request', `非法远端名：${remote}`);
  const cur = await currentBranchRef(root);
  if (!cur) throw new KernelError('conflict', '当前是游离 HEAD，无法推送；请先切到分支');
  if ((await gitExec(root, ['remote', 'get-url', remote])).code !== 0) throw new KernelError('conflict', `仓库没有名为 ${remote} 的远端`);
  const hasUpstream = (await gitExec(root, ['for-each-ref', '--format=%(upstream)', cur.ref])).stdout.trim() !== '';
  // No force, ever. A full src:dst refspec on the command line overrides any remote.<name>.push / push.default config
  // (a bare branch name would inherit a configured "+src:dst" force mapping); `--` ends option parsing.
  const args = ['push', ...(hasUpstream ? [] : ['-u']), '--', remote, `${cur.ref}:${cur.ref}`];
  const r = await gitExec(root, args, 120_000);
  if (r.code !== 0) throw new KernelError('conflict', `git push 失败：${redact((r.stderr || r.stdout).trim()).slice(0, 1500)}`);
  return { remote, branch: cur.name, setUpstream: !hasUpstream, output: redact((r.stderr + r.stdout).trim()) };
}

export interface RepoSlug { host: string; owner: string; repo: string }

/** Host and `owner/repo` of a hosted remote URL (https / ssh / scp-like); null for local paths and unknown shapes. */
export function remoteSlug(url: string): RepoSlug | null {
  const u = url.trim();
  const m = u.match(/^[\w.-]+@([^:/]+):([^/]+)\/([^/]+?)(?:\.git)?\/?$/)
    ?? u.match(/^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return m ? { host: m[1]!.toLowerCase(), owner: m[2]!, repo: m[3]! } : null;
}
export const remoteOwner = (url: string): string | null => remoteSlug(url)?.owner ?? null;

const sameRepo = (a: RepoSlug, b: RepoSlug) => a.host === b.host && `${a.owner}/${a.repo}`.toLowerCase() === `${b.owner}/${b.repo}`.toLowerCase();
const slugName = (s: RepoSlug) => `${s.owner}/${s.repo}`;

function ghFailure(r: GitResult): { reason: 'gh_missing' | 'not_authenticated' | 'failed'; message: string } {
  if (r.enoent) return { reason: 'gh_missing', message: '本机没有找到 gh（GitHub CLI）。请先安装并执行 gh auth login。' };
  const msg = (r.stderr || r.stdout).trim();
  if (/auth login|not logged in|authentication|GH_TOKEN/i.test(msg)) return { reason: 'not_authenticated', message: '本机 gh 尚未登录，请在终端执行 gh auth login。' };
  return { reason: 'failed', message: redact(msg).slice(0, 1500) || `gh 退出码 ${r.code}` };
}

/** Throws a user-facing KernelError for a failed gh call (never swallows it into a guess). */
function ghMustSucceed(r: GitResult, what: string): string {
  if (r.code === 0) return r.stdout;
  throw new KernelError(r.enoent ? 'backend_unavailable' : 'conflict', `${what}：${ghFailure(r).message}`);
}

/** Names of all configured remotes. */
async function remoteNames(root: string): Promise<string[]> {
  return (await gitExec(root, ['remote'])).stdout.split('\n').map((x) => x.trim()).filter(Boolean);
}

/** Repositories a remote points at: fetch URLs and push URLs (git pushes to pushurl, which may be a fork). */
async function remoteSlugs(root: string, name: string, push: boolean): Promise<Array<RepoSlug | null>> {
  const urls = (await gitExec(root, ['remote', 'get-url', ...(push ? ['--push'] : []), '--all', name])).stdout.split('\n').map((x) => x.trim()).filter(Boolean);
  return urls.map(remoteSlug);
}

/**
 * Remotes whose same-named tracking ref equals HEAD, i.e. where this exact commit was really pushed, with the
 * repository git pushes that remote to (its push URL). Several different push repos behind one remote are ambiguous.
 */
async function pushedRemotes(root: string, branch: string): Promise<Array<{ name: string; slug: RepoSlug | null }>> {
  const head = (await gitExec(root, ['rev-parse', 'HEAD'])).stdout.trim();
  const out: Array<{ name: string; slug: RepoSlug | null }> = [];
  for (const name of await remoteNames(root)) {
    const sha = (await gitExec(root, ['rev-parse', '--verify', '-q', `refs/remotes/${name}/${branch}`])).stdout.trim();
    if (!sha || sha !== head) continue;
    const slugs = await remoteSlugs(root, name, true);
    const known = slugs.filter((x): x is RepoSlug => !!x);
    const distinct = known.filter((x, i) => known.findIndex((y) => sameRepo(x, y)) === i);
    if (distinct.length > 1 || (distinct.length === 1 && known.length !== slugs.length)) {
      throw new KernelError('conflict', `远端 ${name} 配置了多个不同的推送地址，无法确定 PR 的来源仓库`);
    }
    out.push({ name, slug: distinct[0] ?? null });
  }
  return out;
}

/**
 * Repository (with host) the PR is opened against, without guessing: the one chosen with `gh repo set-default`, else
 * the single repository all remotes point at. `set-default --view` prints host-less `owner/repo`, so the host comes from
 * the remote that points at that repository (or the only host in use). A failed lookup stops here with gh's own error;
 * only an explicit "no default repository" answer falls back.
 */
async function prBaseRepo(root: string, gh: GhRunner): Promise<RepoSlug> {
  const r = await gh(root, ['repo', 'set-default', '--view'], 30_000);
  if (r.enoent) throw new KernelError('backend_unavailable', ghFailure(r).message);
  const slugs: RepoSlug[] = [];
  for (const name of await remoteNames(root)) {
    for (const sl of [...await remoteSlugs(root, name, false), ...await remoteSlugs(root, name, true)]) if (sl && !slugs.some((x) => sameRepo(x, sl))) slugs.push(sl);
  }
  const set = r.code === 0 ? r.stdout.trim().match(/^([\w.-]+)\/([\w.-]+)$/) : null;
  if (set) {
    const same = slugs.filter((x) => x.owner.toLowerCase() === set[1]!.toLowerCase() && x.repo.toLowerCase() === set[2]!.toLowerCase());
    const matchHosts = [...new Set(same.map((x) => x.host))];
    // gh's answer has no host, so it must be unambiguous: two hosts hosting the same owner/repo cannot be told apart.
    if (matchHosts.length > 1) throw new KernelError('conflict', `gh 默认仓库 ${set[0]} 同时存在于多个主机（${matchHosts.join('、')}），无法确定 PR 创建在哪一个。请只保留一个远端指向它，或在终端用 gh 明确选择。`);
    const hosts = [...new Set(slugs.map((x) => x.host))];
    const host = matchHosts[0] ?? (hosts.length === 1 ? hosts[0] : undefined);
    if (!host) throw new KernelError('conflict', `gh 默认仓库 ${set[0]} 不在任何远端里，且无法确定它所在的 GitHub 主机`);
    return { host, owner: set[1]!, repo: set[2]! };
  }
  const text = (r.stdout + r.stderr).trim();
  if (r.code !== 0 || !/no default repository/i.test(text)) throw new KernelError('conflict', `读取 gh 默认仓库失败：${redact(text).slice(0, 500) || `gh 退出码 ${r.code}`}`);
  // Fetch and push URLs can legitimately differ (fork push); the base is then the fetch side, so only fetch URLs count.
  const fetchOnly: RepoSlug[] = [];
  for (const name of await remoteNames(root)) for (const sl of await remoteSlugs(root, name, false)) if (sl && !fetchOnly.some((x) => sameRepo(x, sl))) fetchOnly.push(sl);
  if (fetchOnly.length === 1) return fetchOnly[0]!;
  throw new KernelError('conflict', '无法确定 PR 的目标仓库（有多个远端且未设置默认仓库）。请先在终端执行 gh repo set-default 选择目标仓库。');
}

/**
 * Creates the PR through the REST API (`gh api`) with every coordinate explicit, so nothing depends on gh's
 * interactive resolution: base repo (above), head = branch when pushed to the base repo itself (also organization
 * repos), `owner:branch` when pushed to a fork, base branch = requested or the base repo's default branch.
 */
export async function ghPrCreate(
  projectDir: AbsPath,
  p: { title: string; body?: string; base?: string; draft?: boolean },
  gh: GhRunner = runGh,
): Promise<GitPrCreateResult> {
  const root = path.resolve(projectDir);
  const title = p.title.trim();
  if (!title) throw new KernelError('bad_request', 'PR 标题不能为空');
  if (p.base !== undefined && (!/^[\w./-]+$/.test(p.base) || p.base.startsWith('-'))) throw new KernelError('bad_request', `非法目标分支：${p.base}`);
  const cur = await currentBranchRef(root);
  if (!cur) throw new KernelError('conflict', '当前是游离 HEAD，无法创建 PR');
  const pushed = await pushedRemotes(root, cur.name);
  if (pushed.length === 0) throw new KernelError('conflict', '当前提交还没有推送到任何远端，请先点“推送”再创建 PR');

  const base = await prBaseRepo(root, gh);
  const target = pushed.find((x) => x.slug && sameRepo(x.slug, base));
  let head = cur.name;
  if (!target) {
    const tracked = (await gitExec(root, ['config', '--get', `branch.${cur.name}.remote`])).stdout.trim();
    const fork = pushed.find((x) => x.name === tracked) ?? pushed.find((x) => x.name === 'origin') ?? pushed[0]!;
    if (!fork.slug) throw new KernelError('conflict', `无法识别远端 ${fork.name} 的仓库地址，不能确定 PR 的来源仓库`);
    if (fork.slug.host !== base.host) throw new KernelError('conflict', `远端 ${fork.name} 与目标仓库不在同一个 GitHub 主机，无法创建 PR`);
    head = `${fork.slug.owner}:${cur.name}`;
  }
  const host = ['--hostname', base.host]; // every REST call names its host explicitly
  const baseBranch = p.base ?? ghMustSucceed(await gh(root, ['api', ...host, `repos/${slugName(base)}`, '--jq', '.default_branch'], 30_000), '读取目标仓库默认分支失败').trim();
  if (!baseBranch) throw new KernelError('conflict', '无法确定目标分支，请在创建 PR 时指定');
  const out = ghMustSucceed(await gh(root, [
    'api', '-X', 'POST', ...host, `repos/${slugName(base)}/pulls`,
    '-f', `title=${title}`, '-f', `body=${p.body ?? ''}`, '-f', `head=${head}`, '-f', `base=${baseBranch}`,
    '-F', `draft=${p.draft === true}`, '--jq', '.html_url',
  ], 90_000), '创建 PR 失败');
  const url = (out.match(/https?:\/\/\S+/) ?? [])[0];
  if (!url) throw new KernelError('internal', `gh 未返回 PR 链接：${redact(out.trim()).slice(0, 300)}`);
  return { url, output: redact(out.trim()) };
}

const BUCKETS: GitCheckBucket[] = ['pass', 'fail', 'pending', 'skipping', 'cancel'];

export async function ghChecks(projectDir: AbsPath, gh: GhRunner = runGh): Promise<GitChecksResult> {
  const root = path.resolve(projectDir);
  const r = await gh(root, ['pr', 'checks', '--json', 'name,state,bucket,workflow,link'], 60_000);
  // gh exits non-zero while checks fail (1) or are pending (8) but still prints JSON, so parse first.
  let rows: unknown = null;
  try { rows = JSON.parse(r.stdout); } catch { /* handled below */ }
  if (!Array.isArray(rows)) {
    const text = (r.stderr + r.stdout).trim();
    if (!r.enoent && /no pull requests? found|could not find any pull request/i.test(text)) {
      return { ok: false, reason: 'no_pr', message: '当前分支还没有 PR，先创建 PR 后才能查看 CI 状态。' };
    }
    if (!r.enoent && /no checks reported/i.test(text)) {
      return { ok: true, branch: null, items: [], summary: { pass: 0, fail: 0, pending: 0, skipping: 0, cancel: 0 } };
    }
    return { ok: false, ...ghFailure(r) };
  }
  const summary: Record<GitCheckBucket, number> = { pass: 0, fail: 0, pending: 0, skipping: 0, cancel: 0 };
  const items: GitCheckItem[] = rows.map((raw) => {
    const o = (raw ?? {}) as Record<string, unknown>;
    const bucket = BUCKETS.includes(o.bucket as GitCheckBucket) ? (o.bucket as GitCheckBucket) : 'pending';
    summary[bucket]++;
    return {
      name: String(o.name ?? ''), state: String(o.state ?? ''), bucket,
      workflow: typeof o.workflow === 'string' && o.workflow ? o.workflow : null,
      link: typeof o.link === 'string' && /^https?:\/\//.test(o.link) ? o.link : null,
    };
  });
  return { ok: true, branch: (await currentBranchRef(root))?.name ?? null, items, summary };
}
