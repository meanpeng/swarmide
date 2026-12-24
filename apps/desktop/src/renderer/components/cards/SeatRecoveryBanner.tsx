import { useRef, useState } from 'react';
import { AlertCircle, ArrowLeftRight, Loader2, RotateCcw } from '@/lib/icons';
import {
  hostResumeBlockReasonOf,
  isHostInterruptedStatusReason,
  type BackendModelList,
  type HostResumeBlockReason,
  type ModelRef,
  type Seat,
} from '@swarmide/shared';
import { Alert, AlertDescription, Badge, Button } from '@/components/ui';
import { cn } from '@/lib/utils';
import { BackendIcon, SeatAvatar, formatModelShortName } from '../../lib/avatars';
import { ModelPicker } from '../ModelPicker';
import { MarkdownContent } from '../MarkdownContent';
import { errorMessage } from '../shared';

const TRANSIENT_RE = /503|capacity|overload|rate\s*limit|temporarily|timeout|容量|繁忙|过载|限流|瞬时|超时|服务暂不可用/i;

const BLOCK_REASON_TEXT: Record<HostResumeBlockReason, string> = {
  loop: '上次自动续跑在正常结束前再次被中断，已停止自动续跑。请核对已完成的操作和当前状态后手动继续。',
  task_paused: '任务已暂停，未自动续跑。点「继续」将恢复任务并先核对已完成的操作。',
  awaiting_user: '正在等待用户回答或确认，未自动续跑。可先处理待办，或手动继续。',
  awaiting_approval: '中断前正在等待用户审批，未自动续跑。请核对当前状态后手动继续。',
  quota_exhausted: '当前引擎额度已用尽，未自动续跑。可切换模型或等待额度恢复后手动继续。',
  expired: '中断时间已超过 24 小时，未自动续跑。请确认仍需继续后手动继续。',
  backend_unavailable: '对应引擎当前不可用，未自动续跑。请检查本机工具或切换模型后手动继续。',
};

const interrupted = (seat: Seat) =>
  seat.lifecycle === 'active' && seat.runtime === 'idle' && isHostInterruptedStatusReason(seat.statusReason);
export const isRecoverableSeatFailure = (seat: Seat): boolean =>
  interrupted(seat) || seat.runtime === 'failed' || seat.runtime === 'quota_blocked' || seat.lifecycle === 'failed_provisioning';

const isTransientCapacityError = (reason: string | null | undefined): boolean => typeof reason === 'string' && TRANSIENT_RE.test(reason);

export interface SeatRecoveryBannerProps {
  seat: Seat;
  compact?: boolean;
  onRetry?: (seat: Seat) => Promise<void> | void;
  onSwitchModel?: (seat: Seat) => void;
  modelLists?: BackendModelList[];
  onSelectModel?: (seat: Seat, model: ModelRef) => Promise<void> | void;
}

export function SeatRecoveryBanner({ seat, compact = false, onRetry, onSwitchModel, modelLists, onSelectModel }: SeatRecoveryBannerProps) {
  const [busyMode, setBusyMode] = useState<'retry' | 'switch' | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const busyRef = useRef(false);

  if (!isRecoverableSeatFailure(seat)) return null;

  const isQuotaBlocked = seat.runtime === 'quota_blocked';
  const isHostInterrupted = interrupted(seat);
  const blockReason = isHostInterrupted ? hostResumeBlockReasonOf(seat.statusReason) : null;
  const isTransient = !isQuotaBlocked && !isHostInterrupted && isTransientCapacityError(seat.statusReason);
  const reasonText = isHostInterrupted
    ? blockReason
      ? BLOCK_REASON_TEXT[blockReason]
      : '继续后会先核对已完成的操作。'
    : seat.lifecycle === 'failed_provisioning' && isHostInterruptedStatusReason(seat.statusReason)
      ? '成员初始化期间应用重启，未自动续跑。可点击重试重新初始化。'
      : seat.statusReason?.trim() ||
        (isQuotaBlocked ? '后端额度已耗尽，请切换模型或等待额度重置。' : '当前成员执行异常，请重试或切换模型恢复。');
  const canInlineSwitch = Boolean(onSelectModel && modelLists?.length);
  const allowSwitchWhenInterrupted = blockReason === 'quota_exhausted' || blockReason === 'backend_unavailable' || blockReason === 'loop';
  const showSwitchButton = (!isHostInterrupted || allowSwitchWhenInterrupted) && (canInlineSwitch || Boolean(onSwitchModel));

  const run = async (mode: 'retry' | 'switch', fallbackMsg: string, fn: () => Promise<void> | void) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyMode(mode);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      setActionError(errorMessage(err, fallbackMsg));
    } finally {
      busyRef.current = false;
      setBusyMode(null);
    }
  };

  return (
    <div
      data-testid={`seat-recovery-banner-${seat.id}`}
      role="status"
      className={cn('space-y-2 rounded-xl bg-muted', compact ? 'px-3 py-2.5' : 'px-3.5 py-3')}
    >
      <div className="flex min-w-0 items-start gap-2">
        <div className="mt-0.5 shrink-0">
          <SeatAvatar handle={seat.handle} size={compact ? 20 : 22} runtime={seat.runtime} />
        </div>
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={`text-ui font-medium ${isQuotaBlocked ? 'text-warning-subtle-foreground' : 'text-destructive-subtle-foreground'}`}
            >
              <span>
                @{seat.handle} {interrupted(seat) ? '上次运行被中断' : isQuotaBlocked ? '额度已耗尽' : '执行异常'}
              </span>
            </span>
            {isTransient && (
              <Badge variant="destructive" data-testid="seat-recovery-transient-badge">
                服务瞬时繁忙 · 可重试
              </Badge>
            )}
            <Badge variant="outline" className="bg-background text-muted-foreground">
              <BackendIcon backend={seat.model.backend} size={11} />
              <span>{formatModelShortName(seat.model.modelId)}</span>
            </Badge>
          </div>
          <div data-testid={`seat-recovery-reason-${seat.id}`} className="break-words text-xs text-muted-foreground">
            <MarkdownContent content={reasonText} compact preserveLineBreaks />
          </div>
        </div>
      </div>

      {(onRetry || showSwitchButton) && (
        <div className="flex flex-wrap items-center justify-end gap-2 pt-0.5">
          {showSwitchButton &&
            (canInlineSwitch && pickerOpen ? (
              <ModelPicker
                value={seat.model}
                modelLists={modelLists!}
                open={pickerOpen}
                onOpenChange={setPickerOpen}
                onChange={(m) =>
                  run('switch', '切换模型失败', async () => {
                    await onSelectModel!(seat, m);
                    setPickerOpen(false);
                  })
                }
              />
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busyMode !== null}
                data-testid={`seat-switch-model-btn-${seat.id}`}
                onClick={() => {
                  onSwitchModel?.(seat);
                  if (canInlineSwitch) setPickerOpen(true);
                }}
              >
                {busyMode === 'switch' ? <Loader2 className="size-3 animate-spin" /> : <ArrowLeftRight className="size-3" />}
                <span>切换模型</span>
              </Button>
            ))}
          {onRetry && (
            <Button
              type="button"
              size="sm"
              disabled={busyMode !== null}
              data-testid={`seat-retry-btn-${seat.id}`}
              onClick={() => void run('retry', '重试失败', () => onRetry(seat))}
            >
              {busyMode === 'retry' ? (
                <>
                  <Loader2 className="size-3 animate-spin" />
                  <span>重试中…</span>
                </>
              ) : (
                <>
                  <RotateCcw className="size-3" />
                  <span>{interrupted(seat) ? '继续' : '一键重试'}</span>
                </>
              )}
            </Button>
          )}
        </div>
      )}

      {actionError && (
        <Alert variant="destructive" data-testid={`seat-recovery-error-${seat.id}`} className="rounded-md bg-background px-2.5 py-1.5">
          <AlertCircle className="size-3.5 shrink-0" />
          <AlertDescription className="text-xs text-destructive-subtle-foreground">{actionError}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
