import { useState } from 'react';
import { CircleCheck, CircleDashed, CircleMinus, CircleX, ExternalLink, GitPullRequest, RefreshCw, Upload } from '@/lib/icons';
import type { CommandResult, AbsPath, GitChecksResult, GitCheckBucket, TaskId } from '@swarmide/shared';
import { Button, Input, Textarea } from '@/components/ui';
import { useSwarmActions, useSwarmControllers } from '../store/SwarmContext';
import { errorMessage } from './shared';
import { useShallowSwarm } from './useShallowSelector';

const BUCKET_ICON: Record<GitCheckBucket, { Icon: typeof CircleCheck; cls: string; label: string }> = {
  pass: { Icon: CircleCheck, cls: 'text-success-subtle-foreground', label: '通过' },
  fail: { Icon: CircleX, cls: 'text-destructive-subtle-foreground', label: '失败' },
  pending: { Icon: CircleDashed, cls: 'text-warning-subtle-foreground', label: '进行中' },
  skipping: { Icon: CircleMinus, cls: 'text-muted-foreground', label: '已跳过' },
  cancel: { Icon: CircleMinus, cls: 'text-muted-foreground', label: '已取消' },
};

interface RemoteProps {
  projectDir: AbsPath;
  taskId: TaskId | null;
  branch: string | null;
  onChanged?: () => void;
}
const emptyPr = { title: '', body: '', draft: false };
const drafts = new Map<string, typeof emptyPr>();
export function GitRemoteBar(props: RemoteProps) {
  const scope = JSON.stringify([props.taskId, props.projectDir]);
  return <RemoteActions key={scope} scope={scope} {...props} />;
}
type Action = 'push' | 'pr' | 'checks' | 'branches' | 'switch' | 'pull' | 'history' | 'patch';
function RemoteActions({ projectDir, taskId, branch, onChanged, scope }: RemoteProps & { scope: string }) {
  const { pushNotice } = useSwarmActions();
  const ctl = useSwarmControllers();
  const { client } = useShallowSwarm((s) => ({ client: s.client }));
  const [confirmPush, setConfirmPush] = useState(false);
  const [busy, setBusy] = useState<null | Action>(null);
  const [prOpen, setPrOpen] = useState(false);
  const [pr, setPr] = useState(() => drafts.get(scope) ?? emptyPr);
  const { title, body, draft } = pr;
  const edit = (change: Partial<typeof emptyPr>) => {
    const next = { ...pr, ...change };
    drafts.set(scope, next);
    setPr(next);
  };
  const [branches, setBranches] = useState<string[] | null>(null);
  const [name, setName] = useState('');
  const [history, setHistory] = useState<CommandResult<'git/history'> | null>(null);
  const [patch, setPatch] = useState<{ sha: string; text: string } | null>(null);
  const [prUrl, setPrUrl] = useState<string | null>(null);
  const [checks, setChecks] = useState<GitChecksResult | null>(null);

  const runAction = async (kind: Action, label: string, fn: () => Promise<void>) => {
    if (!client || busy) return;
    setBusy(kind);
    try {
      await fn();
    } catch (err) {
      pushNotice('error', `${label}失败：${errorMessage(err)}`, taskId);
    } finally {
      setBusy(null);
    }
  };

  const push = () => {
    if (!confirmPush) {
      setConfirmPush(true);
      return;
    }
    setConfirmPush(false);
    void runAction('push', '推送', async () => {
      const r = await ctl.git.push({ projectDir });
      pushNotice('info', `已推送 ${r.branch} 到 ${r.remote}${r.setUpstream ? '（已设置上游分支）' : ''}`, taskId);
      onChanged?.();
    });
  };

  const createPr = () => {
    if (!title.trim()) return;
    void runAction('pr', '创建 PR', async () => {
      const r = await ctl.git.createPr({ projectDir, title: title.trim(), body, draft });
      setPrUrl(r.url);
      setPrOpen(false);
      if (drafts.get(scope) === pr) {
        drafts.delete(scope);
        setPr(emptyPr);
      }
      pushNotice('info', `已创建 PR：${r.url}`, taskId);
    });
  };

  const change = (target: string, create: boolean) =>
    void runAction('switch', create ? '新建分支' : '切换分支', async () => {
      await (create ? ctl.git.createBranch : ctl.git.switchBranch)({ projectDir, branch: target });
      setBranches(null);
      setName('');
      setHistory(null);
      setPatch(null);
      setPrUrl(null);
      setChecks(null);
      onChanged?.();
    });
  return (
    <div data-testid="git-remote-bar" className="space-y-2 px-5 pb-3 text-ui">
      <div className="flex flex-wrap items-center gap-2">
        <div className="-ml-2.5 flex items-center gap-0.5" title="使用本机已有的 git / gh 登录状态">
          <Button
            type="button"
            size="sm"
            variant={confirmPush ? 'default' : 'ghost'}
            data-testid="git-push-btn"
            disabled={busy !== null || !branch}
            onClick={push}
            onBlur={() => setConfirmPush(false)}
          >
            <Upload className="size-3.5" />
            {busy === 'push' ? '推送中…' : confirmPush ? `确认推送 ${branch ?? ''}` : '推送'}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="git-pr-toggle-btn"
            disabled={busy !== null}
            onClick={() => setPrOpen((v) => !v)}
          >
            <GitPullRequest className="size-3.5" />
            创建 PR
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="git-checks-btn"
            disabled={busy !== null}
            onClick={() => void runAction('checks', '查看 CI 状态', async () => setChecks(await ctl.git.checks({ projectDir })))}
          >
            <RefreshCw className={`size-3.5 ${busy === 'checks' ? 'animate-spin' : ''}`} />
            CI 状态
          </Button>
        </div>
        <Button
          size="sm"
          variant="ghost"
          disabled={!!busy}
          onClick={() =>
            branches
              ? setBranches(null)
              : void runAction('branches', '读取分支', async () => setBranches(await ctl.git.branches({ projectDir })))
          }
        >
          分支
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!!busy || !branch}
          onClick={() =>
            void runAction('pull', '拉取', async () => {
              await ctl.git.pull({ projectDir });
              setHistory(null);
              setPatch(null);
              setChecks(null);
              onChanged?.();
              pushNotice('info', '已快进拉取或已是最新', taskId);
            })
          }
        >
          拉取
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!!busy}
          onClick={() =>
            history
              ? setHistory(null)
              : void runAction('history', '读取提交历史', async () => {
                  setPatch(null);
                  setHistory(await ctl.git.history({ projectDir }));
                })
          }
        >
          提交历史
        </Button>
      </div>
      {branches && (
        <div className="space-y-2 rounded-xl bg-muted p-3">
          <div className="flex gap-2">
            <Input placeholder="新分支名" value={name} onChange={(e) => setName(e.target.value)} />
            <Button size="sm" disabled={!!busy || !name.trim()} onClick={() => change(name.trim(), true)}>
              新建并切换
            </Button>
          </div>
          <div className="max-h-40 overflow-auto">
            {branches.map((b) => (
              <Button
                key={b}
                className="w-full justify-start"
                size="sm"
                variant="ghost"
                disabled={!!busy || b === branch}
                onClick={() => change(b, false)}
              >
                {b === branch ? '当前 · ' : ''}
                {b}
              </Button>
            ))}
          </div>
        </div>
      )}
      {history && (
        <div className="max-h-72 overflow-auto rounded-xl bg-muted p-3">
          {history.map((c) => (
            <div key={c.sha}>
              <button
                type="button"
                className="block w-full truncate p-1 text-left hover:bg-background"
                title={c.subject}
                disabled={!!busy}
                onClick={() =>
                  patch?.sha === c.sha
                    ? setPatch(null)
                    : void runAction('patch', '读取改动', async () =>
                        setPatch({ sha: c.sha, text: await ctl.git.patch({ projectDir, sha: c.sha }) }),
                      )
                }
              >
                <span className="text-muted-foreground">
                  {c.sha.slice(0, 8)} · {c.date.slice(0, 10)} · {c.author}
                </span>{' '}
                {c.subject}
              </button>
              {patch?.sha === c.sha && <pre className="overflow-x-auto bg-background p-2 text-xs">{patch.text || '没有文件改动'}</pre>}
            </div>
          ))}
        </div>
      )}

      {prOpen && (
        <div data-testid="git-pr-form" className="space-y-2 rounded-xl bg-muted p-3.5">
          <Input value={title} onChange={(e) => edit({ title: e.target.value })} placeholder="PR 标题" aria-label="PR 标题" />
          <Textarea
            value={body}
            onChange={(e) => edit({ body: e.target.value })}
            placeholder="PR 说明（可选）"
            aria-label="PR 说明"
            rows={3}
            className="resize-y"
          />
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-1.5 text-muted-foreground">
              <input type="checkbox" checked={draft} onChange={(e) => edit({ draft: e.target.checked })} />
              草稿 PR
            </label>
            <span className="text-muted-foreground">需要先推送分支。</span>
            <Button
              type="button"
              size="sm"
              className="ml-auto"
              data-testid="git-pr-submit-btn"
              disabled={busy !== null || !title.trim()}
              onClick={createPr}
            >
              {busy === 'pr' ? '创建中…' : '提交 PR'}
            </Button>
          </div>
        </div>
      )}

      {prUrl && (
        <div data-testid="git-pr-url" className="flex items-center gap-1.5">
          <GitPullRequest className="size-3.5 text-muted-foreground" />
          <button
            type="button"
            className="cursor-pointer truncate text-info-subtle-foreground underline-offset-2 hover:underline"
            onClick={() => window.open(prUrl, '_blank')}
          >
            {prUrl}
          </button>
        </div>
      )}

      {checks && (
        <div data-testid="git-checks-panel" className="space-y-1.5 rounded-xl bg-muted p-3.5">
          {!checks.ok ? (
            <div data-testid="git-checks-error" className="text-muted-foreground">
              {checks.message}
            </div>
          ) : !checks.items.length ? (
            <div className="text-muted-foreground">这个 PR 还没有上报任何检查。</div>
          ) : (
            <>
              <div className="text-muted-foreground" data-testid="git-checks-summary">
                通过 {checks.summary.pass} · 失败 {checks.summary.fail} · 进行中 {checks.summary.pending}
                {checks.summary.skipping + checks.summary.cancel > 0
                  ? ` · 跳过/取消 ${checks.summary.skipping + checks.summary.cancel}`
                  : ''}
              </div>
              {checks.items.map((c, i) => {
                const { Icon, cls, label } = BUCKET_ICON[c.bucket];
                return (
                  <div key={`${c.name}-${i}`} data-testid={`git-check-${c.bucket}`} className="flex items-center gap-2">
                    <Icon className={`size-3.5 shrink-0 ${cls}`} aria-label={label} />
                    <span className="truncate">
                      {c.workflow ? `${c.workflow} / ` : ''}
                      {c.name}
                    </span>
                    <span className="text-muted-foreground">{label}</span>
                    {c.link && (
                      <button
                        type="button"
                        aria-label="打开检查详情"
                        className="ml-auto cursor-pointer text-muted-foreground hover:text-foreground"
                        onClick={() => window.open(c.link!, '_blank')}
                      >
                        <ExternalLink className="size-3.5" />
                      </button>
                    )}
                  </div>
                );
              })}
            </>
          )}
        </div>
      )}
    </div>
  );
}
