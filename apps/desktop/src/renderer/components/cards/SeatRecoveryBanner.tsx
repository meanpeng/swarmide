import { useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, ArrowLeftRight, Loader2, RotateCcw } from 'lucide-react';
import { BACKEND_LABEL, type BackendModelList, type ModelRef, type Seat } from '@swarmide/shared';
import { Alert, AlertDescription, Badge, Button } from '@/components/ui';
import { BackendIcon, SeatAvatar, formatModelShortName } from '../../lib/avatars';
import { ModelPicker } from '../ModelPicker';
import { MarkdownContent } from '../MarkdownContent';
import { errorMessage } from '../shared';

const TRANSIENT_RE = /503|capacity|overload|rate\s*limit|temporarily|timeout|容量|繁忙|过载|限流|瞬时|超时|服务暂不可用/i;

export const isRecoverableSeatFailure = (seat: Seat): boolean =>
  seat.runtime === 'failed' || seat.runtime === 'quota_blocked' || seat.lifecycle === 'failed_provisioning';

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
  const isTransient = !isQuotaBlocked && isTransientCapacityError(seat.statusReason);
  const reasonText =
    seat.statusReason?.trim() ||
    (isQuotaBlocked ? '后端额度已耗尽，请切换模型或等待额度重置。' : '当前成员执行异常，请重试或切换模型恢复。');
  const canInlineSwitch = Boolean(onSelectModel && modelLists?.length);
  const showSwitchButton = canInlineSwitch || Boolean(onSwitchModel);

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
      className={`space-y-2 rounded-xl border ${compact ? 'px-3 py-2.5' : 'px-3.5 py-3'} ${isQuotaBlocked ? 'border-warning-line bg-warning-subtle' : 'border-destructive-line bg-destructive-subtle'}`}
    >
      <div className="flex min-w-0 items-start gap-2">
        <div className="mt-0.5 shrink-0">
          <SeatAvatar handle={seat.handle} size={compact ? 20 : 22} runtime={seat.runtime} />
        </div>
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={`inline-flex items-center gap-1 text-ui font-semibold ${isQuotaBlocked ? 'text-warning-subtle-foreground' : 'text-destructive-subtle-foreground'}`}
            >
              <AlertTriangle className="size-3.5 shrink-0" />
              <span>
                @{seat.handle} {isQuotaBlocked ? '额度已耗尽' : '执行异常'}
              </span>
            </span>
            {isTransient && (
              <Badge variant="destructive" data-testid="seat-recovery-transient-badge">
                服务瞬时繁忙 · 可重试
              </Badge>
            )}
            <Badge variant="outline" className="bg-background text-muted-foreground">
              <BackendIcon backend={seat.model.backend} size={11} />
              <span>
                {formatModelShortName(seat.model.modelId)} · {BACKEND_LABEL[seat.model.backend]}
              </span>
            </Badge>
          </div>
          <div
            data-testid={`seat-recovery-reason-${seat.id}`}
            className={`break-words text-xs ${isQuotaBlocked ? 'text-warning-subtle-foreground' : 'text-destructive-subtle-foreground'}`}
          >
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
                  <span>一键重试</span>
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
