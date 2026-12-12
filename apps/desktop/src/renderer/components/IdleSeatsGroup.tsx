import { useState } from 'react';
import { ChevronRight, Loader2 } from 'lucide-react';
import type { ClearIdleRosterResult, Seat } from '@swarmide/shared';
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions } from '../store/SwarmContext';
import { SeatAvatar, formatModelShortName } from '../lib/avatars';
import { errorMessage } from './shared';
import { EphemeralTag } from './EphemeralTag';

export function IdleSeatsGroup({ seats }: { seats: Seat[] }) {
  const { clearIdleSeats, setDrawerSeatId } = useSwarmActions();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ClearIdleRosterResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!seats.length && !result && !error) return null;

  const run = async () => {
    setConfirming(false);
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await clearIdleSeats(seats.map((s) => s.id)));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const skipped = result?.skipped ?? [];
  return (
    <div data-testid="idle-seats-group" className="pt-1">
      {seats.length > 0 && (
        <div className="-mx-1.5 flex items-center gap-1 rounded-lg px-1.5 hover:bg-accent">
          <button
            type="button"
            data-testid="idle-seats-toggle"
            aria-expanded={open}
            aria-controls="idle-seats-list"
            onClick={() => setOpen((v) => !v)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm py-1.5 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <ChevronRight aria-hidden="true" className={cn('size-3 shrink-0 transition-transform duration-150', open && 'rotate-90')} />
            <span className="truncate">闲置历史成员 ({seats.length})</span>
          </button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="idle-seats-clear"
            disabled={busy}
            onClick={() => setConfirming(true)}
            className="h-6 shrink-0 px-2 text-2xs text-muted-foreground hover:text-foreground"
          >
            {busy ? (
              <>
                <Loader2 className="size-3 animate-spin" />
                清理中…
              </>
            ) : (
              '清理闲置'
            )}
          </Button>
        </div>
      )}
      {open && seats.length > 0 && (
        <ul id="idle-seats-list" data-testid="idle-seats-list" className="-mx-1.5 space-y-0.5">
          {seats.map((seat) => (
            <li key={seat.id}>
              <button
                type="button"
                data-testid={`idle-seat-${seat.id}`}
                onClick={() => setDrawerSeatId(seat.id)}
                title={`查看 @${seat.handle} 详情`}
                className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1 text-left opacity-75 outline-none transition-colors hover:bg-accent hover:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/60"
              >
                <SeatAvatar handle={seat.handle} size={18} runtime={seat.runtime} />
                <span className="min-w-0 flex-1 truncate text-xs text-foreground">{seat.handle}</span>
                {seat.ephemeral && <EphemeralTag />}
                <span className="shrink-0 text-2xs text-muted-foreground">{formatModelShortName(seat.model.modelId)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <div
          role="alert"
          data-testid="idle-seats-error"
          className="mt-1 rounded-lg border border-destructive-line bg-destructive-subtle px-2.5 py-1.5 text-2xs text-destructive-subtle-foreground"
        >
          清理失败：{error}
        </div>
      )}
      {skipped.length > 0 && (
        <div
          role="status"
          data-testid="idle-seats-skipped"
          className="mt-1 space-y-0.5 rounded-lg border border-warning-line bg-warning-subtle px-2.5 py-1.5 text-2xs text-warning-subtle-foreground"
        >
          <div>
            已移除 {result!.removed.length} 个，{skipped.length} 个未移除：
          </div>
          {skipped.map((s) => (
            <div key={s.seatId} data-testid={`idle-seat-skipped-${s.seatId}`}>
              @{s.handle}：{s.reason}
            </div>
          ))}
        </div>
      )}

      <Dialog
        open={confirming}
        onOpenChange={(v) => {
          if (!v) setConfirming(false);
        }}
      >
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>清理 {seats.length} 个闲置历史成员？</DialogTitle>
            <DialogDescription className="text-ui">
              仅从当前任务移除，不影响花名册及其他任务：{seats.map((s) => `@${s.handle}`).join('、')}。
              主控和本任务参与过的成员不受影响；移除前会再次核对，期间开始工作的成员会自动跳过。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setConfirming(false)}>
              取消
            </Button>
            <Button variant="destructive" size="sm" data-testid="idle-seats-confirm" onClick={() => void run()}>
              确认清理
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
