import { AlertCircle } from 'lucide-react';
import { Badge, Button } from '@/components/ui';
import { formatModelShortName } from '../../lib/avatars';
import { formatMentionRejections } from '../shared';
import type { useComposerSend } from './useComposerSend';

/** Route, pending-model, follow-up mode and send-error badges above the composer. */
export function ComposerRouteBar({ sendState, hasPayload }: { sendState: ReturnType<typeof useComposerSend>; hasPayload: boolean }) {
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2 px-1">
      {sendState.rejections.length > 0 ? (
        <Badge data-testid="route-badge" variant="destructive" className="gap-1.5 px-2.5 py-0.5 text-xs">
          <AlertCircle className="size-3.5" />
          <span>草稿已保留：{formatMentionRejections(sendState.rejections)}</span>
        </Badge>
      ) : sendState.routeInfo.kind === 'direct' ? (
        <Badge data-testid="route-badge" variant="default" className="bg-info text-info-foreground px-2.5 py-0.5 text-xs">
          {sendState.routeInfo.label}
        </Badge>
      ) : sendState.routeInfo.kind === 'lead_orchestrate' ? (
        <Badge data-testid="route-badge" variant="info" className="px-2.5 py-0.5 text-xs">
          {sendState.routeInfo.label}
        </Badge>
      ) : null}

      {sendState.pendingTargetModel && sendState.rejections.length === 0 && (
        <Badge data-testid="pending-model-badge" variant="secondary" className="gap-1.5 px-2.5 py-0.5 text-xs">
          <span>
            待切模型：{formatModelShortName(sendState.pendingTargetModel.modelId)}
            {sendState.targetIsRunning ? ' · 当前回合结束后可发送' : ' · 发送新消息时生效'}
          </span>
        </Badge>
      )}

      {sendState.targetIsRunning && hasPayload && sendState.rejections.length === 0 && !sendState.pendingTargetModel && (
        <div className="inline-flex items-center gap-1.5">
          <Badge data-testid="steer-mode-badge" variant="info" className="gap-1.5 px-2.5 py-0.5 text-xs">
            <span className="h-1.5 w-1.5 rounded-full bg-info animate-pulse" />
            <span>
              {sendState.effectiveFollowUpMode === 'steer'
                ? '运行中 · 发送将直接插话注入当前回合'
                : sendState.supportsNativeSteer
                  ? '运行中 · 已选排队，将在当前回合结束后发送'
                  : '运行中 · 发送将自动排队到下一轮'}
            </span>
          </Badge>
          {sendState.supportsNativeSteer && sendState.targetSeat && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="followup-mode-toggle"
              onClick={() =>
                sendState.setFollowUpOverride({
                  seatId: sendState.targetSeat!.id,
                  mode: sendState.effectiveFollowUpMode === 'steer' ? 'queue' : 'steer',
                })
              }
              className="h-6 rounded-full px-2 text-2xs"
            >
              {sendState.effectiveFollowUpMode === 'steer' ? '改为排队' : '改为插话'}
            </Button>
          )}
        </div>
      )}

      {sendState.sendError && (
        <Badge data-testid="send-error-banner" variant="warning" className="gap-1.5 px-2.5 py-0.5 text-xs">
          <AlertCircle className="size-3.5 shrink-0" />
          <span>{sendState.sendError}</span>
        </Badge>
      )}
    </div>
  );
}
