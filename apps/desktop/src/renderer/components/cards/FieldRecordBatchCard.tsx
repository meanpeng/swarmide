import { useEffect, useMemo, useRef, useState } from 'react';
import { BookCheck, CheckCircle2, RefreshCw } from 'lucide-react';
import {
  PROFILE_LIMITS, ROLE_CATEGORY_LABEL,
  type BoardSeq, type ExpectedFieldRecordDraft, type FieldRecord, type FieldRecordBatchGatePayload,
  type FieldRecordBatchItemDecision, type FieldRecordId, type TaskId,
} from '@swarmide/shared';
import { Badge, Button, Textarea } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions } from '../../store/SwarmContext';
import { SeatAvatar, formatEffortLabel } from '../../lib/avatars';
import { MarkdownContent } from '../MarkdownContent';
import { ActivityDisclosure } from '../timeline/ActivityRow';
import {
  ATTRIBUTION_LABEL, CONFOUNDER_LABEL, RECORD_STATUS_LABEL, errorText, isRpcConflict, recordMetricPills, recordStatusOf,
} from './talentShared';
import { useAuthoritativeTalentGate } from './useAuthoritativeTalentGate';

interface DraftState { summary: string; include: boolean; baseline: string }

const charCount = (s: string) => [...s].length;

/** 草稿摘要未变时保留用户的编辑与勾选；内核改写过的草稿重置为最新摘要。 */
function syncDrafts(prev: Record<string, DraftState>, drafts: FieldRecord[]): Record<string, DraftState> {
  const next: Record<string, DraftState> = {};
  for (const r of drafts) {
    const old = prev[r.id];
    next[r.id] = old && old.baseline === r.summary ? old : { summary: r.summary, include: old?.include ?? true, baseline: r.summary };
  }
  return next;
}

function RecordMeta({ rec }: { rec: FieldRecord }) {
  const pills = recordMetricPills(rec);
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
      <span className="inline-flex items-center gap-1 font-semibold text-foreground"><SeatAvatar handle={rec.seatHandle} size={15} />@{rec.seatHandle}</span>
      {rec.roleCategory && <Badge variant="muted">{ROLE_CATEGORY_LABEL[rec.roleCategory]}</Badge>}
      {rec.profileKey && <span className="font-mono">{rec.profileKey}</span>}
      {rec.effort && formatEffortLabel(rec.effort) && <span>· {formatEffortLabel(rec.effort)}</span>}
      {rec.attributionQuality && rec.attributionQuality !== 'clean' && <Badge variant="warning">{ATTRIBUTION_LABEL[rec.attributionQuality]}</Badge>}
      {(rec.confounders ?? []).map((c) => <Badge key={c} variant="outline">{CONFOUNDER_LABEL[c]}</Badge>)}
      {pills.length > 0 && <span className="tabular-nums">{pills.join(' · ')}</span>}
    </div>
  );
}

/**
 * 批量实测确认卡：逐条编辑摘要、勾选写入或忽略；提交时带上用户看到的草稿集合做乐观并发校验，
 * 内核发现草稿已变化时刷新确认卡并提示重新核对。
 */
export function FieldRecordBatchCard({ taskId, gateSeq, payload: boardPayload }: { taskId: TaskId; gateSeq: BoardSeq; payload: FieldRecordBatchGatePayload }) {
  const { decideFieldRecordBatch, refreshActiveSnapshot } = useSwarmActions();
  const { payload, refetch, applyResolved } = useAuthoritativeTalentGate(taskId, gateSeq, boardPayload);
  const records = useMemo(() => {
    const seen = new Set<string>();
    return payload.records.filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
  }, [payload.records]);
  const drafts = useMemo(() => records.filter((r) => recordStatusOf(r) === 'draft'), [records]);
  const [state, setState] = useState<Record<string, DraftState>>(() => syncDrafts({}, drafts));
  const [submitting, setSubmitting] = useState<'submit' | 'ignore_all' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflictNote, setConflictNote] = useState<string | null>(null);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const lockRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const draftSignature = drafts.map((r) => `${r.id}\u0000${r.summary}`).join('\u0001');
  useEffect(() => {
    setState((prev) => syncDrafts(prev, drafts));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在草稿集合或摘要变化时同步
  }, [draftSignature]);

  const pending = payload.status === 'pending' && drafts.length > 0;

  if (!pending) {
    const counts = records.reduce<Record<string, number>>((acc, r) => {
      const st = recordStatusOf(r);
      acc[st] = (acc[st] ?? 0) + 1;
      return acc;
    }, {});
    const parts = (['confirmed', 'ignored', 'revoked'] as const).filter((k) => counts[k]).map((k) => `${RECORD_STATUS_LABEL[k]} ${counts[k]}`);
    return (
      <ActivityDisclosure
        data-testid={`field-record-batch-receipt-${gateSeq}`} open={receiptOpen} onOpenChange={setReceiptOpen}
        icon={<CheckCircle2 className="text-muted-foreground" />}
        label={<><span className="text-foreground/85">实测记录已处理</span><span className="mx-1.5 text-muted-foreground/60">·</span>{parts.join(' · ') || `${records.length} 条`}</>}
      >
        {records.map((rec) => (
          <div key={rec.id} className="space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <RecordMeta rec={rec} />
              <Badge variant={recordStatusOf(rec) === 'confirmed' ? 'success' : 'muted'}>{RECORD_STATUS_LABEL[recordStatusOf(rec)]}</Badge>
            </div>
            <div className={cn('text-foreground', recordStatusOf(rec) !== 'confirmed' && 'text-muted-foreground line-through decoration-muted-foreground/50')}>
              <MarkdownContent content={rec.summary} compact preserveLineBreaks />
            </div>
          </div>
        ))}
      </ActivityDisclosure>
    );
  }

  const included = drafts.filter((r) => state[r.id]?.include !== false);
  const invalid = included.some((r) => {
    const s = (state[r.id]?.summary ?? r.summary).trim();
    return !s || charCount(s) > PROFILE_LIMITS.SUMMARY_MAX_LEN;
  });

  const run = async (mode: 'submit' | 'ignore_all') => {
    if (lockRef.current) return;
    lockRef.current = true;
    setSubmitting(mode);
    setError(null);
    setConflictNote(null);
    // 并发校验用内核下发的原始摘要（用户审阅的版本），编辑后的文本走 items。
    const expectedDrafts: ExpectedFieldRecordDraft[] = drafts.map((r) => ({ recordId: r.id, summary: r.summary }));
    const items: FieldRecordBatchItemDecision[] | undefined = mode === 'submit'
      ? drafts.map((r) => {
          const st = state[r.id];
          if (st?.include === false) return { recordId: r.id as FieldRecordId, action: 'ignore' as const };
          const summary = (st?.summary ?? r.summary).trim();
          return { recordId: r.id as FieldRecordId, action: 'confirm' as const, ...(summary !== r.summary ? { summary } : {}) };
        })
      : undefined;
    try {
      const res = await decideFieldRecordBatch({
        taskId, gateSeq, expectedDrafts,
        ...(mode === 'ignore_all' ? { decision: 'ignore_all' as const } : { decision: 'confirm_all' as const, items }),
      });
      // 用回包立即切到终态回执：旧页或补渲染的卡收不到推送，也不能指望父层刷新后还留着它。
      const decided = new Map([...res.confirmed, ...res.ignored].map((r) => [r.id, r]));
      applyResolved({ ...payload, status: 'resolved', decidedAt: Date.now(), records: payload.records.map((r) => decided.get(r.id) ?? r) });
    } catch (err) {
      const conflict = isRpcConflict(err);
      let refreshed = false;
      if (conflict) {
        const snapOk = await refreshActiveSnapshot().then(() => true, () => false);
        const exactOk = await refetch().catch(() => false);
        refreshed = snapOk || exactOk;
      }
      if (!mountedRef.current) return;
      if (conflict && refreshed) setConflictNote(`${errorText(err)}。确认卡已刷新为最新内容，请重新核对后再提交。`);
      else if (conflict) setError(`${errorText(err)}。刷新确认卡失败，你的编辑已保留，请稍后重试。`);
      else setError(errorText(err));
    } finally {
      if (mountedRef.current) {
        lockRef.current = false;
        setSubmitting(null);
      }
    }
  };

  const nonDraft = records.filter((r) => recordStatusOf(r) !== 'draft');

  return (
    <div data-testid={`field-record-batch-card-${gateSeq}`} className="space-y-2.5 rounded-xl border border-border bg-card p-3.5 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-success/10 text-success-subtle-foreground"><BookCheck className="size-3.5" /></span>
          <span className="text-ui font-semibold text-foreground">实测记录批量确认</span>
          <Badge variant="muted">{drafts.length} 条待确认</Badge>
        </div>
        <span className="text-2xs text-muted-foreground">取消勾选的记录会被忽略，不写入人才库</span>
      </div>

      {conflictNote && (
        <div role="status" data-testid={`field-record-batch-conflict-${gateSeq}`} className="flex items-start gap-1.5 rounded-lg border border-warning/25 bg-warning/8 px-2.5 py-1.5 text-2xs text-warning-subtle-foreground">
          <RefreshCw className="mt-0.5 size-3 shrink-0" /><span>{conflictNote}</span>
        </div>
      )}

      <div className="space-y-2">
        {drafts.map((rec) => {
          const st = state[rec.id] ?? { summary: rec.summary, include: true, baseline: rec.summary };
          const len = charCount(st.summary.trim());
          const over = len > PROFILE_LIMITS.SUMMARY_MAX_LEN;
          return (
            <div key={rec.id} data-testid={`field-record-batch-item-${rec.id}`} className={cn('space-y-1.5 rounded-lg border border-border bg-muted/30 p-2.5', !st.include && 'opacity-60')}>
              <div className="flex items-start gap-2">
                <input
                  type="checkbox" checked={st.include} aria-label={`写入 @${rec.seatHandle} 的实测记录`}
                  data-testid={`field-record-batch-include-${rec.id}`}
                  disabled={submitting !== null}
                  onChange={(e) => setState((prev) => ({ ...prev, [rec.id]: { ...st, include: e.target.checked } }))}
                  className="mt-0.5 size-3.5 shrink-0 accent-primary"
                />
                <RecordMeta rec={rec} />
              </div>
              <Textarea
                value={st.summary} rows={2} disabled={!st.include || submitting !== null}
                aria-label={`@${rec.seatHandle} 的实测摘要`}
                data-testid={`field-record-batch-summary-${rec.id}`}
                onChange={(e) => setState((prev) => ({ ...prev, [rec.id]: { ...st, summary: e.target.value } }))}
                className="rounded-lg text-ui leading-relaxed"
              />
              {st.include && (over || !st.summary.trim()) && (
                <p className="text-2xs text-destructive-subtle-foreground">
                  {over ? `摘要最多 ${PROFILE_LIMITS.SUMMARY_MAX_LEN} 字（当前 ${len} 字）` : '摘要不能为空'}
                </p>
              )}
            </div>
          );
        })}
      </div>

      {nonDraft.length > 0 && (
        <div className="text-2xs text-muted-foreground">
          另有 {nonDraft.length} 条已处理：{nonDraft.map((r) => `@${r.seatHandle}（${RECORD_STATUS_LABEL[recordStatusOf(r)]}）`).join('、')}
        </div>
      )}

      {error && <p role="alert" className="text-2xs text-destructive-subtle-foreground">{error}</p>}
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="outline" size="sm" disabled={submitting !== null} onClick={() => void run('ignore_all')}>
          {submitting === 'ignore_all' ? '处理中…' : '全部忽略'}
        </Button>
        <Button type="button" size="sm" disabled={submitting !== null || invalid} onClick={() => void run('submit')} data-testid={`field-record-batch-submit-${gateSeq}`}>
          {submitting === 'submit'
            ? '写入中…'
            : included.length === drafts.length
              ? `确认写入 ${included.length} 条`
              : included.length === 0 ? '忽略全部' : `写入 ${included.length} 条 · 忽略 ${drafts.length - included.length} 条`}
        </Button>
      </div>
    </div>
  );
}
