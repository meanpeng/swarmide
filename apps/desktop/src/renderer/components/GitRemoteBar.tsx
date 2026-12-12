import { useState } from 'react';
import { CircleCheck, CircleDashed, CircleMinus, CircleX, ExternalLink, GitPullRequest, RefreshCw, Upload } from 'lucide-react';
import type { AbsPath, GitChecksResult, GitCheckBucket, TaskId } from '@swarmide/shared';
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

export function GitRemoteBar({
  projectDir,
  taskId,
  branch,
  onChanged,
}: {
  projectDir: AbsPath;
  taskId: TaskId | null;
  branch: string | null;
  onChanged?: () => void;
}) {
  const { pushNotice } = useSwarmActions();
  const ctl = useSwarmControllers();
  const { client } = useShallowSwarm((s) => ({ client: s.client }));
  const [confirmPush, setConfirmPush] = useState(false);
  const [busy, setBusy] = useState<null | 'push' | 'pr' | 'checks'>(null);
  const [prOpen, setPrOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [draft, setDraft] = useState(false);
  const [prUrl, setPrUrl] = useState<string | null>(null);
  const [checks, setChecks] = useState<GitChecksResult | null>(null);

  const runAction = async (kind: 'push' | 'pr' | 'checks', label: string, fn: () => Promise<void>) => {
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
      setTitle('');
      setBody('');
      pushNotice('info', `已创建 PR：${r.url}`, taskId);
    });
  };

  return (
    <div data-testid="git-remote-bar" className="m-3 space-y-2 rounded-xl border border-border bg-card px-3.5 py-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-foreground">远端</span>
        <span className="text-muted-foreground">需要你手动触发；使用本机已有的 git / gh 登录状态。</span>
        <div className="ml-auto flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant={confirmPush ? 'default' : 'outline'}
            data-testid="git-push-btn"
            disabled={busy !== null || !branch}
            onClick={push}
            onBlur={() => setConfirmPush(false)}
          >
            <Upload className="size-3" />
            {busy === 'push' ? '推送中…' : confirmPush ? `确认推送 ${branch ?? ''}` : '推送'}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="git-pr-toggle-btn"
            disabled={busy !== null}
            onClick={() => setPrOpen((v) => !v)}
          >
            <GitPullRequest className="size-3" />
            创建 PR
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="git-checks-btn"
            disabled={busy !== null}
            onClick={() => void runAction('checks', '查看 CI 状态', async () => setChecks(await ctl.git.checks({ projectDir })))}
          >
            <RefreshCw className={`size-3 ${busy === 'checks' ? 'animate-spin' : ''}`} />
            CI 状态
          </Button>
        </div>
      </div>

      {prOpen && (
        <div data-testid="git-pr-form" className="space-y-2 border-t border-border pt-2">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="PR 标题" aria-label="PR 标题" />
          <Textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder="PR 说明（可选）"
            aria-label="PR 说明"
            rows={3}
            className="resize-y"
          />
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-1.5 text-muted-foreground">
              <input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} />
              草稿 PR
            </label>
            <span className="text-muted-foreground">分支需已推送；将用 gh 在默认目标分支上创建。</span>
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
        <div data-testid="git-pr-url" className="flex items-center gap-1.5 border-t border-border pt-2">
          <GitPullRequest className="size-3 text-muted-foreground" />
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
        <div data-testid="git-checks-panel" className="space-y-1 border-t border-border pt-2">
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
                        <ExternalLink className="size-3" />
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
