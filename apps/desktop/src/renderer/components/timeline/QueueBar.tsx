import { useState } from 'react';
import { AlertCircle, Check, ChevronDown, ChevronUp, Clock, Paperclip, Pencil, SendHorizontal, Trash2, X } from 'lucide-react';
import type { CommandResult, DraftMention, QueuedMessageId, QueueSendNowResult } from '@swarmide/shared';
import { resolveBackendFollowUpCapability } from '../ModelPicker';
import { Badge, Button, Input } from '@/components/ui';
import { useSwarmActions } from '../../store/SwarmContext';
import { useShallowSwarm } from '../useShallowSelector';
import { MarkdownContent } from '../MarkdownContent';
import { formatMentionRejections } from '../shared';
import type { QueuedMessageItem } from '../../store/timelineTypes';

export interface QueueBarProps {
  items: QueuedMessageItem[];
  resolveTargetHandle?: (item: QueuedMessageItem) => string | null;
  canSteerItem?: (item: QueuedMessageItem) => boolean;
  onEdit: (
    item: QueuedMessageItem,
    nextText: string,
    nextMentions: DraftMention[],
  ) => Promise<CommandResult<'queue/update'> | null> | CommandResult<'queue/update'> | null | void;
  onDelete: (id: QueuedMessageId) => Promise<boolean | void> | void;
  onSendNow: (id: QueuedMessageId) => Promise<QueueSendNowResult | null> | void;
}

function reconcileEditedMentions(nextText: string, prevMentions: DraftMention[]): DraftMention[] {
  if (!prevMentions.length) return [];
  const next: DraftMention[] = [];
  let from = 0;
  for (const m of prevMentions) {
    const token = `@${m.handle}`;
    const idx = nextText.indexOf(token, from);
    if (idx >= 0) {
      next.push({ seatId: m.seatId, handle: m.handle, start: idx, end: idx + token.length });
      from = idx + token.length;
    }
  }
  return next;
}

export function QueueBar({ items, resolveTargetHandle, canSteerItem, onEdit, onDelete, onSendNow }: QueueBarProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});

  if (items.length === 0) return null;

  const withBusy = async (id: string, fn: () => Promise<unknown> | unknown) => {
    setBusyIds((p) => ({ ...p, [id]: true }));
    try {
      await fn();
    } finally {
      setBusyIds((p) => {
        const n = { ...p };
        delete n[id];
        return n;
      });
    }
  };

  const commitEdit = (item: QueuedMessageItem) => {
    const trimmed = editDraft.trim();
    if (!trimmed) return;
    void withBusy(item.id, async () => {
      setEditError(null);
      const res = await onEdit(item, trimmed, reconcileEditedMentions(trimmed, item.mentions ?? []));
      if (res && res.ok === false) {
        setEditError(formatMentionRejections(res.rejections));
        return;
      }
      setEditingId(null);
    });
  };

  return (
    <div data-testid="composer-queue-bar" className="shrink-0 bg-background px-6 pt-2 pb-0.5">
      <div className="mx-auto max-w-[780px] overflow-hidden rounded-2xl border border-border bg-surface">
        <div className="flex items-center justify-between gap-2 border-b border-border bg-muted px-3.5 py-1.5">
          <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <Clock className="size-3.5 text-info-subtle-foreground" />
            <span>待发队列</span>
            <Badge variant="info" data-testid="queue-count-badge" className="h-4 min-w-4 px-1.5 tabular-nums">
              {items.length}
            </Badge>
            <span className="text-2xs font-normal text-muted-foreground">当前回合结束后自动按序投递</span>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setCollapsed((v) => !v)}
            className="h-6 gap-0.5 px-1.5 text-2xs text-muted-foreground"
          >
            <span>{collapsed ? '展开' : '收起'}</span>
            {collapsed ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
          </Button>
        </div>

        {!collapsed && (
          <ul className="m-0 max-h-[200px] list-none divide-y divide-border overflow-y-auto p-0">
            {items.map((item, idx) => {
              const isEditing = editingId === item.id;
              const isBusy = Boolean(busyIds[item.id]);
              const attachmentCount = item.attachments?.length ?? 0;
              const targetHandle = resolveTargetHandle?.(item) ?? null;
              const canSteer = canSteerItem?.(item) ?? false;
              const hasRejections = Boolean(item.rejections?.length);
              return (
                <li
                  key={item.id}
                  data-testid={`queue-item-${item.id}`}
                  className="group space-y-1 bg-card px-3.5 py-2 text-ui transition-colors hover:bg-surface"
                >
                  <div className="flex items-center justify-between gap-2.5">
                    {isEditing ? (
                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        <Input
                          autoFocus
                          data-testid={`queue-edit-input-${item.id}`}
                          value={editDraft}
                          disabled={isBusy}
                          onChange={(e) => setEditDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              commitEdit(item);
                            }
                            if (e.key === 'Escape') {
                              e.preventDefault();
                              setEditingId(null);
                              setEditError(null);
                            }
                          }}
                          className="h-7 min-w-0 flex-1 text-ui"
                        />
                        <Button
                          type="button"
                          size="sm"
                          data-testid={`queue-save-btn-${item.id}`}
                          disabled={isBusy}
                          onClick={() => commitEdit(item)}
                        >
                          <Check className="size-3" />
                          保存
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={isBusy}
                          onClick={() => {
                            setEditingId(null);
                            setEditError(null);
                          }}
                          title="取消编辑"
                        >
                          <X className="size-3.5" />
                        </Button>
                      </div>
                    ) : (
                      <>
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-muted text-2xs font-medium tabular-nums text-muted-foreground">
                            {idx + 1}
                          </span>
                          {targetHandle && (
                            <Badge variant="info" className="shrink-0 rounded-md">
                              @{targetHandle}
                            </Badge>
                          )}
                          <div className="min-w-0 truncate text-foreground" title={item.text}>
                            <MarkdownContent content={item.text} inline />
                          </div>
                          {attachmentCount > 0 && (
                            <Badge variant="muted" className="shrink-0 rounded-sm">
                              <Paperclip className="size-2.5" />
                              {attachmentCount}
                            </Badge>
                          )}
                          {item.sendNowAt !== null && !hasRejections && (
                            <Badge variant="info" data-testid={`queue-promoted-tag-${item.id}`} className="shrink-0">
                              即将优先发送
                            </Badge>
                          )}
                          {hasRejections && (
                            <Badge variant="destructive" className="shrink-0">
                              <AlertCircle className="size-2.5" />
                              提及失效
                            </Badge>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            data-testid={`queue-send-now-btn-${item.id}`}
                            disabled={isBusy}
                            onClick={() => void withBusy(item.id, () => onSendNow(item.id))}
                            className="h-6 border-info-line bg-info-subtle px-2 text-2xs text-info-subtle-foreground hover:bg-info-subtle hover:text-info-subtle-foreground"
                            title={canSteer ? '立即插话到当前回合' : '优先发送这条消息'}
                          >
                            <SendHorizontal className="size-3" />
                            <span>{isBusy ? '处理中…' : canSteer ? '立即插话' : '立即发送'}</span>
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            data-testid={`queue-edit-btn-${item.id}`}
                            disabled={isBusy}
                            onClick={() => {
                              setEditingId(item.id);
                              setEditDraft(item.text);
                              setEditError(null);
                            }}
                            className="text-muted-foreground hover:text-foreground"
                            title="编辑排队消息"
                            aria-label="编辑排队消息"
                          >
                            <Pencil className="size-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            data-testid={`queue-delete-btn-${item.id}`}
                            disabled={isBusy}
                            onClick={() => void withBusy(item.id, () => onDelete(item.id))}
                            className="text-muted-foreground hover:bg-destructive-subtle hover:text-destructive-subtle-foreground"
                            title="删除排队消息"
                            aria-label="删除排队消息"
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
                        </div>
                      </>
                    )}
                  </div>
                  {isEditing && editError && <div className="pl-1 text-2xs text-destructive-subtle-foreground">更新被拒：{editError}</div>}
                  {!isEditing && hasRejections && (
                    <div className="pl-6 text-2xs text-destructive-subtle-foreground">
                      无法投递：{formatMentionRejections(item.rejections)}，请编辑或删除。
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

export function ConnectedQueueBar() {
  const { getSeatHandle, updateQueuedMessage, removeQueuedMessage, sendQueuedMessageNow } = useSwarmActions();
  const { activeTaskId, seats, leadSeatId, capabilities, queuedMessages } = useShallowSwarm((s) => ({
    activeTaskId: s.activeTaskId,
    seats: s.snapshot?.seats,
    leadSeatId: s.snapshot?.task.leadSeatId,
    capabilities: s.capabilities,
    queuedMessages: s.queuedMessages,
  }));
  if (!activeTaskId || queuedMessages.length === 0) return null;
  const seatById = new Map((seats ?? []).map((s) => [s.id, s]));
  return (
    <QueueBar
      items={queuedMessages}
      resolveTargetHandle={(item) => {
        const seat = seatById.get(item.seatId);
        if (seat) return seat.id === leadSeatId && item.route.mode === 'lead' ? null : seat.handle;
        return getSeatHandle(activeTaskId, item.seatId);
      }}
      canSteerItem={(item) => {
        const seat = seatById.get(item.seatId);
        return seat?.runtime === 'running' && resolveBackendFollowUpCapability(seat.model.backend, capabilities).supportsNativeSteer;
      }}
      onEdit={(item, nextText, nextMentions) => updateQueuedMessage(activeTaskId, item.id, nextText, nextMentions, item.attachments)}
      onDelete={(id) => removeQueuedMessage(activeTaskId, id)}
      onSendNow={(id) => sendQueuedMessageNow(activeTaskId, id)}
    />
  );
}
