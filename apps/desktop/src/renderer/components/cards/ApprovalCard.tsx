import { useState } from 'react';
import { ChevronDown, ChevronRight, Folder, ShieldAlert, Terminal } from '@/lib/icons';
import type { ApprovalRequest } from '@swarmide/shared';
import { Alert, AlertDescription, Badge, Button, FeedbackLine, Input } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions } from '../../store/SwarmContext';
import { SeatAvatar } from '../../lib/avatars';
import { errorMessage } from '../shared';

export function ApprovalCard({ approval, inDock = false }: { approval: ApprovalRequest; inDock?: boolean }) {
  const { getSeatHandle, respondApproval } = useSwarmActions();
  const [expanded, setExpanded] = useState(false);
  const [commandExpanded, setCommandExpanded] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handle = getSeatHandle(approval.taskId, approval.seatId);
  const isPending = approval.state === 'pending';

  const act = async (decision: 'allow_once' | 'allow_session' | 'deny') => {
    setBusy(true);
    setError(null);
    try {
      await respondApproval(approval.id, decision, decision === 'deny' ? reason : undefined);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid={`approval-card-${approval.id}`} className={cn('space-y-2', inDock ? 'px-1' : 'rounded-xl bg-muted p-3.5')}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <SeatAvatar handle={handle} size={20} />
          <span className="shrink-0 text-xs font-medium text-muted-foreground">@{handle}</span>
          <span className="truncate text-ui font-semibold text-foreground">{approval.title}</span>
          {approval.sandboxEscape && (
            <Badge data-testid="badge-sandbox-escape" className="shrink-0 border-transparent bg-destructive text-destructive-foreground">
              <ShieldAlert className="size-3" />
              沙箱外执行
            </Badge>
          )}
          {approval.networkEgress && (
            <Badge data-testid="badge-network-egress" className="shrink-0 border-transparent bg-destructive text-destructive-foreground">
              <ShieldAlert className="size-3" />
              网络外发
            </Badge>
          )}
          {approval.hardGate && (
            <Badge variant="destructive" className="shrink-0">
              <ShieldAlert className="size-3" />
              硬门禁 · 不可白名单
            </Badge>
          )}
        </div>
        {!isPending && (
          <Badge variant={approval.state === 'approved' ? 'success' : 'muted'} className="shrink-0">
            {approval.state === 'approved' ? '已批准' : approval.state === 'denied' ? '已拒绝' : '已作废'}
          </Badge>
        )}
      </div>

      {isPending && approval.sandboxEscape && (
        <Alert variant="destructive" data-testid="sandbox-escape-note" className="rounded-md px-2.5 py-1.5">
          <AlertDescription className="text-xs leading-snug text-destructive-subtle-foreground">
            这条命令在系统沙箱里被拦下，模型要求<strong>不受沙箱限制</strong>
            地重试。批准后它可以读写沙箱之外的文件、访问网络，每次都要单独确认。
          </AlertDescription>
        </Alert>
      )}
      {isPending && approval.networkEgress && (
        <Alert variant="destructive" data-testid="network-egress-note" className="rounded-md px-2.5 py-1.5">
          <AlertDescription className="text-xs leading-snug text-destructive-subtle-foreground">
            沙箱里的命令想连接外部主机。联网默认全部禁止，每个主机都要你单独确认。
          </AlertDescription>
        </Alert>
      )}

      {(approval.command || approval.paths.length > 0) && (
        <div className="space-y-1 rounded-md bg-background px-2.5 py-1.5 text-xs">
          {approval.command && (
            <div className="space-y-1">
              <div className="flex items-start gap-1.5 font-mono text-foreground">
                <Terminal className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                <code
                  className={`min-w-0 break-all leading-snug ${commandExpanded ? 'whitespace-pre-wrap' : 'line-clamp-3'}`}
                  title={approval.command}
                >
                  {approval.command}
                </code>
              </div>
              {(approval.command.includes('\n') || approval.command.length > 180) && (
                <button
                  type="button"
                  onClick={() => setCommandExpanded((v) => !v)}
                  className="ml-5 cursor-pointer text-xs text-muted-foreground hover:text-foreground"
                >
                  {commandExpanded ? '收起命令' : '展开完整命令'}
                </button>
              )}
            </div>
          )}
          {approval.paths.length > 0 && (
            <div className="truncate text-xs text-muted-foreground" title={approval.paths.join(', ')}>
              路径：<span className="font-mono text-foreground">{approval.paths.join(', ')}</span>
            </div>
          )}
        </div>
      )}

      {isPending && (
        <Input
          aria-label="拒绝原因"
          placeholder="拒绝原因（可选）"
          disabled={busy}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            e.preventDefault();
            e.stopPropagation();
            if (!busy) void act('deny');
          }}
        />
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 whitespace-nowrap text-xs text-muted-foreground hover:text-foreground"
        >
          {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
          <span>详情</span>
        </button>
        {isPending && (
          <div className="ml-auto flex min-w-0 max-w-full items-center justify-end gap-1.5">
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void act('deny')}>
              拒绝
            </Button>
            {!approval.hardGate && approval.sessionPattern && !approval.sessionDisabledReason && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                title={`本任务内同类都允许：${approval.sessionPattern}`}
                onClick={() => void act('allow_session')}
                className="min-w-0 max-w-[280px]"
              >
                <span className="shrink-0 whitespace-nowrap">本任务内同类都允许：</span>
                <code className="truncate font-mono">{approval.sessionPattern}</code>
              </Button>
            )}
            {!approval.hardGate && !approval.sessionPattern && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled
                data-testid="allow-session-disabled"
                title={approval.sessionDisabledReason ?? undefined}
              >
                本任务内同类都允许
              </Button>
            )}
            <Button type="button" size="sm" disabled={busy} onClick={() => void act('allow_once')}>
              仅这一次
            </Button>
          </div>
        )}
      </div>

      {isPending && approval.sessionDisabledReason && (
        <p data-testid="session-disabled-reason" className="text-xs text-muted-foreground">
          {approval.hardGate ? '' : '不能「本任务内同类都允许」：'}
          {approval.sessionDisabledReason}
        </p>
      )}
      <FeedbackLine text={error} />

      {expanded && (
        <div className="space-y-1.5 border-t border-border pt-1.5 text-xs">
          {approval.cwd && (
            <div className="flex items-center gap-1.5 text-muted-foreground">
              <Folder className="size-3 shrink-0" />
              <span className="truncate font-mono">{approval.cwd}</span>
            </div>
          )}
          <pre className="max-h-[160px] overflow-x-auto rounded-md bg-background p-2 font-mono text-foreground">
            {JSON.stringify(approval.rawInput, null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
}
