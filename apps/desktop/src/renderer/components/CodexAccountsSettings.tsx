import { useCallback, useEffect, useRef, useState } from 'react';
import { formatLocalClock, LOCAL_CODEX_ACCOUNT, type CodexAccountsView, type CodexAccountView } from '@swarmide/shared';
import { ArrowDown, ArrowUp, ExternalLink, Loader2, Plus, Trash2 } from '@/lib/icons';
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FeedbackLine,
  ListGroup,
  PageSection,
  Switch,
} from '@/components/ui';
import { useSwarmActions, useSwarmControllers, useSwarmSelector } from '../store/SwarmContext';
import { formatQuotaRemaining, formatQuotaWindowLabel, formatResetTime } from '../lib/metricsFormat';
import { errorMessage } from './shared';

const isLocal = (a: CodexAccountView) => a.id === LOCAL_CODEX_ACCOUNT;

function AccountUsage({ account }: { account: CodexAccountView }) {
  if (!account.enabled) return null;
  if (account.needsLogin)
    return (
      <p className="text-xs text-warning-subtle-foreground">
        {isLocal(account) ? '在终端运行 codex login 重新登录' : '登录已失效，重新登录后才会使用'}
      </p>
    );
  if (!account.quota?.windows.length) return <p className="text-xs text-muted-foreground">额度未知</p>;
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-muted-foreground">
      {account.quota.windows.map((w) => (
        <span key={w.name} className="tabular-nums">
          {formatQuotaWindowLabel(w)} {formatQuotaRemaining(w, account.quota!.provenance)} · {formatResetTime(w.resetsAt)}
        </span>
      ))}
    </div>
  );
}

/** 「Codex 账号」：添加、排序、启停和移除账号；额度用完时内核按这里的顺序自动换号。 */
export function CodexAccountsSettings() {
  const { pushNotice, refreshQuotas } = useSwarmActions();
  const { codexAccounts: ctl } = useSwarmControllers();
  const client = useSwarmSelector((s) => s.client);
  const [view, setView] = useState<CodexAccountsView | null>(null);
  const [busy, setBusy] = useState(false);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [removing, setRemoving] = useState<CodexAccountView | null>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const next = await ctl.get().catch(() => null);
    if (next && seq === loadSeq.current) setView(next);
  }, [ctl]);

  useEffect(() => {
    if (!client) return;
    void load();
    const off = ctl.onUpdated(() => void load());
    return () => {
      loadSeq.current++;
      off();
    };
  }, [client, ctl, load]);

  const waiting = Boolean(view?.login);
  useEffect(() => {
    if (!waiting) setAuthUrl(null);
  }, [waiting]);

  // The quota cards list one pool per enabled account, so they follow the list.
  const pools = view?.accounts.map((a) => `${a.id}:${a.enabled}`).join() ?? null;
  const lastPools = useRef<string | null>(null);
  useEffect(() => {
    if (pools !== null && lastPools.current !== null && lastPools.current !== pools) void refreshQuotas().catch(() => {});
    lastPools.current = pools;
  }, [pools, refreshQuotas]);

  const run = async (what: string, action: () => Promise<CodexAccountsView>) => {
    setBusy(true);
    try {
      const next = await action();
      loadSeq.current++;
      setView(next);
    } catch (err) {
      pushNotice('error', `${what}失败：${errorMessage(err)}`, null);
    } finally {
      setBusy(false);
    }
  };

  const signIn = async (accountId?: string) => {
    setBusy(true);
    try {
      const { authUrl: url } = await ctl.login(accountId ? { accountId } : {});
      setAuthUrl(url);
      window.open(url, '_blank', 'noreferrer');
    } catch (err) {
      pushNotice('error', `登录失败：${errorMessage(err)}`, null);
    } finally {
      setBusy(false);
    }
  };

  if (!view?.supported) return null;
  const { accounts, login, loginResult } = view;
  const enabledCount = accounts.filter((a) => a.enabled).length;

  return (
    <PageSection
      title="Codex 账号"
      desc="当前账号额度用完后，按下面的顺序换到下一个有额度的账号，成员在原会话里继续。"
      testId="settings-codex-accounts"
      action={
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy || waiting}
          data-testid="codex-account-add"
          onClick={() => void signIn()}
        >
          <Plus className="size-3.5" />
          添加账号
        </Button>
      }
    >
      <ListGroup>
        <div className="flex items-start justify-between gap-4 px-4 py-3">
          <div className="min-w-0 space-y-0.5">
            <div className="text-sm font-medium text-foreground">额度用完自动换号</div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              所有账号都用完时，等最早恢复的账号到点后自动继续。关闭后只提示，不换号。
            </p>
          </div>
          <Switch
            className="mt-0.5"
            checked={view.autoSwitch}
            disabled={busy}
            data-testid="codex-auto-switch"
            aria-label="额度用完自动换号"
            onCheckedChange={(enabled) => void run('保存自动换号设置', () => ctl.setAutoSwitch({ enabled }))}
          />
        </div>
        {accounts.map((a, i) => (
          <div key={a.id} data-testid={`codex-account-${a.number}`} className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0 space-y-1">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="text-sm font-medium text-foreground">
                  账号 {a.number}
                  {isLocal(a) && ' · 本机登录'}
                </span>
                {a.plan && <span className="text-xs text-muted-foreground">{a.plan}</span>}
                {a.current && <Badge variant="info">当前</Badge>}
                {a.needsLogin && <Badge variant="warning">需重新登录</Badge>}
                {!a.enabled && <Badge variant="muted">已停用</Badge>}
              </div>
              {a.email && <div className="truncate text-xs text-muted-foreground">{a.email}</div>}
              <AccountUsage account={a} />
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {!isLocal(a) && a.needsLogin && (
                <Button type="button" variant="outline" size="sm" disabled={busy || waiting} onClick={() => void signIn(a.id)}>
                  重新登录
                </Button>
              )}
              {a.enabled && !a.current && !a.needsLogin && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => void run('切换账号', () => ctl.setCurrent({ accountId: a.id }))}
                >
                  设为当前
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={busy || i === 0}
                aria-label={`上移账号 ${a.number}`}
                onClick={() => void run('调整顺序', () => ctl.update({ accountId: a.id, move: 'up' }))}
              >
                <ArrowUp className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={busy || i === accounts.length - 1}
                aria-label={`下移账号 ${a.number}`}
                onClick={() => void run('调整顺序', () => ctl.update({ accountId: a.id, move: 'down' }))}
              >
                <ArrowDown className="size-3.5" />
              </Button>
              {!isLocal(a) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={busy}
                  aria-label={`移除账号 ${a.number}`}
                  onClick={() => setRemoving(a)}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              )}
              <Switch
                className="ml-1"
                checked={a.enabled}
                disabled={busy || (a.enabled && enabledCount === 1)}
                aria-label={`启用账号 ${a.number}`}
                onCheckedChange={(enabled) => void run(enabled ? '启用账号' : '停用账号', () => ctl.update({ accountId: a.id, enabled }))}
              />
            </div>
          </div>
        ))}
      </ListGroup>

      {login && (
        <div data-testid="codex-login-waiting" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" />
          <span>请在浏览器里完成登录，{formatLocalClock(login.expiresAt)} 前有效</span>
          {authUrl && (
            <Button type="button" variant="ghost" size="sm" onClick={() => window.open(authUrl, '_blank', 'noreferrer')}>
              <ExternalLink className="size-3.5" />
              重新打开登录页
            </Button>
          )}
          <Button type="button" variant="ghost" size="sm" onClick={() => void run('取消登录', () => ctl.cancelLogin())}>
            取消登录
          </Button>
        </div>
      )}
      {!login && loginResult && <FeedbackLine text={loginResult.message} ok={loginResult.ok} size="xs" testId="codex-login-result" />}

      <Dialog open={removing !== null} onOpenChange={(open) => !open && setRemoving(null)}>
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>移除账号 {removing?.number}？</DialogTitle>
            <DialogDescription className="text-ui">
              应用会退出这个账号并删除它的登录信息。已有会话保留，改用其他账号继续。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setRemoving(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              size="sm"
              data-testid="codex-account-remove-confirm"
              onClick={() => {
                const accountId = removing!.id;
                setRemoving(null);
                void run('移除账号', () => ctl.remove({ accountId }));
              }}
            >
              移除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageSection>
  );
}
