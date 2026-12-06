import { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2, PenLine, X } from 'lucide-react';
import {
  BACKEND_LABEL, FIELD_RECORD_CONFOUNDERS, PROFILE_LIMITS, ROLE_CATEGORIES, ROLE_CATEGORY_LABEL, formatLocalDateTime,
  type BackendKind, type BoardEvent, type BoardSeq, type Effort, type FieldRecord, type FieldRecordConfounder, type RoleCategory, type Seat, type TaskId,
} from '@swarmide/shared';
import { Button, Textarea } from '@/components/ui';
import { useSwarmActions } from '../../store/SwarmContext';
import { useShallowSwarm } from '../useShallowSelector';
import { formatEffortLabel, formatModelShortName } from '../../lib/avatars';
import { CONFOUNDER_LABEL, RECORD_STATUS_LABEL, errorText, recordStatusOf } from './talentShared';

const charCount = (s: string) => [...s].length;
const SELECT_CLASS = 'h-8 w-full rounded-lg border border-input bg-background px-2 text-ui text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-60';
const NONE = '';

const defaultCategory = (seat: Seat | undefined): RoleCategory => (seat?.role === 'lead' ? 'lead' : 'impl');

interface SegmentOption { segmentId: string; backend: BackendKind; modelId: string; effort: Effort | null; firstAt: number }
interface SegmentSighting extends SegmentOption { seatId: string }

/** 向前补扫的历史页数上限（每页 200 条），只提取执行段元数据，不保留事件正文。 */
const MAX_SCAN_PAGES = 10;

const segmentLabel = (s: Pick<SegmentOption, 'modelId' | 'effort'>) => {
  const effort = formatEffortLabel(s.effort);
  return `${formatModelShortName(s.modelId)}${effort ? `（${effort}）` : ''}`;
};

function sightingsFromEvents(events: readonly BoardEvent[]): SegmentSighting[] {
  const out: SegmentSighting[] = [];
  for (const ev of events) {
    const snap = ev.fromSnapshot;
    if (ev.from.kind !== 'seat' || !snap?.segmentId) continue;
    out.push({ seatId: ev.from.seatId, segmentId: snap.segmentId, backend: snap.backend, modelId: snap.modelId, effort: snap.effort ?? null, firstAt: ev.createdAt });
  }
  return out;
}

function sightingsFromRecords(records: readonly FieldRecord[]): SegmentSighting[] {
  return records.flatMap((r) => (r.seatId && r.segmentId && r.backend && r.modelId
    ? [{ seatId: r.seatId, segmentId: r.segmentId, backend: r.backend, modelId: r.modelId, effort: r.effort ?? null, firstAt: r.createdAt }]
    : []));
}

/**
 * 内核没有执行段列表接口，这里从已下发的事实还原：岗位消息的 fromSnapshot.segmentId（含向前补扫的历史页）与已确认实测记录。
 * 评价一律显式绑定所选执行段，提交前展示的模型与推理强度即是实际写入的执行段。
 */
function useSeatSegments(taskId: TaskId) {
  const { client, boardEvents, pendingTalentGates, fieldRecords } = useShallowSwarm((st) => ({
    client: st.client,
    boardEvents: st.boardEvents,
    fieldRecords: st.fieldRecords,
    pendingTalentGates: st.snapshot?.task.id === taskId ? st.snapshot.pendingTalentGates : undefined,
  }));
  const [scanned, setScanned] = useState<SegmentSighting[]>([]);
  const [scanning, setScanning] = useState(false);
  const oldestLoaded = useMemo(
    () => boardEvents.reduce<number | null>((min, e) => (e.taskId === taskId && (min === null || e.seq < min) ? e.seq : min), null),
    [boardEvents, taskId],
  );

  useEffect(() => {
    if (!client || oldestLoaded === null || oldestLoaded <= 1) return;
    let cancelled = false;
    setScanning(true);
    void (async () => {
      const found: SegmentSighting[] = [];
      let cursor = oldestLoaded;
      try {
        for (let i = 0; i < MAX_SCAN_PAGES && !cancelled; i++) {
          const page = await client.call('board/page', { taskId, beforeSeq: cursor as BoardSeq, limit: 200 });
          if (!page.length) break;
          found.push(...sightingsFromEvents(page));
          cursor = page.reduce((min, e) => Math.min(min, e.seq), cursor);
          if (page.length < 200) break;
        }
      } catch { /* 补扫失败时只用已加载的事实 */ }
      if (!cancelled) { setScanned(found); setScanning(false); }
    })();
    return () => { cancelled = true; };
  }, [client, taskId, oldestLoaded]);

  const sightings = useMemo(() => [
    ...scanned,
    ...sightingsFromEvents([...boardEvents, ...(pendingTalentGates ?? [])].filter((e) => e.taskId === taskId)),
    ...sightingsFromRecords(fieldRecords.filter((r) => r.taskId === taskId)),
  ], [scanned, boardEvents, pendingTalentGates, fieldRecords, taskId]);

  const segmentsOf = useCallback((seatId: string): SegmentOption[] => {
    const map = new Map<string, SegmentOption>();
    for (const s of sightings) {
      if (s.seatId !== seatId) continue;
      const prev = map.get(s.segmentId);
      if (!prev || s.firstAt < prev.firstAt) map.set(s.segmentId, { segmentId: s.segmentId, backend: s.backend, modelId: s.modelId, effort: s.effort, firstAt: s.firstAt });
    }
    return [...map.values()].sort((a, b) => a.firstAt - b.firstAt);
  }, [sightings]);

  return { segmentsOf, scanning, fieldRecords };
}

/**
 * 用户手动记录实测评价（evaluator = 'user'）。主控不能评价自己的模型，这里是给主控模型留实测记录的唯一通道，
 * 同样可以评价任一成员。岗位在本任务中用过多个模型时，必须选定具体执行段，避免评价落到另一张简历上。
 */
export function UserFieldRecordForm({ taskId, taskTitle, seats, onClose }: { taskId: TaskId; taskTitle: string; seats: Seat[]; onClose?: () => void }) {
  const { createUserFieldRecord } = useSwarmActions();
  const { segmentsOf, scanning, fieldRecords } = useSeatSegments(taskId);
  const ordered = useMemo(
    () => [...seats].sort((a, b) => (a.role === 'lead' ? -1 : b.role === 'lead' ? 1 : 0)),
    [seats],
  );
  const [seatId, setSeatId] = useState<string>(ordered[0]?.id ?? '');
  const seat = ordered.find((s) => s.id === seatId);
  const [segmentId, setSegmentId] = useState<string>(NONE);
  const [category, setCategory] = useState<RoleCategory>(defaultCategory(ordered[0]));
  const [summary, setSummary] = useState('');
  const [confounders, setConfounders] = useState<FieldRecordConfounder[]>([]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; ok: boolean } | null>(null);

  const segments = useMemo(() => (seat ? segmentsOf(seat.id) : []), [seat, segmentsOf]);
  const chosen = segments.find((s) => s.segmentId === segmentId) ?? null;
  const currentHasSegment = seat
    ? segments.some((s) => s.backend === seat.model.backend && s.modelId === seat.model.modelId && (s.effort ?? null) === (seat.model.effort ?? null))
    : false;

  // 只有一个已知执行段时自动选中；所选执行段不再存在时清空。
  useEffect(() => {
    if (segmentId !== NONE && !segments.some((s) => s.segmentId === segmentId)) setSegmentId(NONE);
    else if (segmentId === NONE && segments.length === 1) setSegmentId(segments[0]!.segmentId);
  }, [segments, segmentId]);

  const trimmed = summary.trim();
  const len = charCount(trimmed);
  const over = len > PROFILE_LIMITS.SUMMARY_MAX_LEN;
  const needsSegment = !chosen;

  const submit = async () => {
    if (busy || !seat || !trimmed || over || !chosen) return;
    setBusy(true);
    setResult(null);
    const startedAt = Date.now();
    const knownIds = new Set(fieldRecords.map((r) => r.id));
    try {
      const rec = await createUserFieldRecord({
        taskId, seatId: seat.id, summary: trimmed, roleCategory: category,
        segmentId: chosen.segmentId,
        ...(confounders.length ? { confounders } : {}),
      });
      const target = rec.modelId ? segmentLabel({ modelId: rec.modelId, effort: rec.effort ?? null }) : (rec.profileKey ?? '未知模型');
      const status = recordStatusOf(rec);
      // 内核按「任务 + 执行段 + 评语」幂等：相同评语返回原记录，原记录可能已被撤销。
      if (status !== 'confirmed') {
        setResult({ text: `你对 @${seat.handle}（${target}）的这条评价此前${RECORD_STATUS_LABEL[status]}，相同评语不会重新写入；如需重新记录，请修改评语后再提交。`, ok: false });
      } else if (knownIds.has(rec.id) || rec.createdAt < startedAt - 1000) {
        setResult({ text: `你对 @${seat.handle}（${target}）的这条评价已经记录过，未重复写入。`, ok: false });
      } else {
        setResult({ text: `已记录你对 @${seat.handle} 在 ${target} 执行段上的实测评价。`, ok: true });
        setSummary('');
        setConfounders([]);
      }
    } catch (err) {
      setResult({ text: errorText(err), ok: false });
    } finally {
      setBusy(false);
    }
  };

  if (!ordered.length) {
    return <div className="rounded-xl border border-dashed border-border py-6 text-center text-ui text-muted-foreground">当前任务没有可评价的岗位</div>;
  }

  return (
    <div data-testid="user-field-record-form" className="space-y-3 rounded-xl border border-border bg-card p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-ui font-semibold text-foreground"><PenLine className="size-3.5" />记录实测评价</div>
          <p className="mt-0.5 truncate text-2xs text-muted-foreground">任务「{taskTitle}」· 你的评价会以「用户评价」写入对应模型执行段的实测记录</p>
        </div>
        {onClose && (
          <Button type="button" variant="ghost" size="sm" aria-label="关闭实测评价" onClick={onClose} className="h-6 w-6 p-0 text-muted-foreground"><X className="size-3.5" /></Button>
        )}
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <label className="space-y-1 text-2xs text-muted-foreground">
          <span>评价对象</span>
          <select
            aria-label="评价对象" data-testid="user-field-record-seat" className={SELECT_CLASS} value={seatId} disabled={busy}
            onChange={(e) => {
              setSeatId(e.target.value);
              setSegmentId(NONE);
              setCategory(defaultCategory(ordered.find((s) => s.id === e.target.value)));
            }}
          >
            {ordered.map((s) => (
              <option key={s.id} value={s.id}>{s.role === 'lead' ? '主控' : '成员'} @{s.handle}</option>
            ))}
          </select>
        </label>
        <label className="space-y-1 text-2xs text-muted-foreground">
          <span>模型执行段</span>
          <select
            aria-label="模型执行段" data-testid="user-field-record-segment" className={SELECT_CLASS} value={segmentId} disabled={busy}
            onChange={(e) => setSegmentId(e.target.value)}
          >
            <option value={NONE}>{segments.length ? '请选择执行段' : scanning ? '正在查找执行段…' : '暂无可评价的执行段'}</option>
            {segments.map((s, i) => (
              <option key={s.segmentId} value={s.segmentId}>第 {i + 1} 段 · {segmentLabel(s)} · {formatLocalDateTime(s.firstAt)} 起</option>
            ))}
          </select>
        </label>
        <label className="space-y-1 text-2xs text-muted-foreground">
          <span>岗位类别</span>
          <select
            aria-label="岗位类别" data-testid="user-field-record-category" className={SELECT_CLASS} value={category} disabled={busy}
            onChange={(e) => setCategory(e.target.value as RoleCategory)}
          >
            {ROLE_CATEGORIES.map((c) => <option key={c} value={c}>{ROLE_CATEGORY_LABEL[c]}</option>)}
          </select>
        </label>
      </div>

      {seat && (
        <div data-testid="user-field-record-target" className="space-y-0.5 text-2xs text-muted-foreground">
          {chosen ? (
            <p>评价将写入 <span className="font-medium text-foreground">{segmentLabel(chosen)}</span> 执行段（{BACKEND_LABEL[chosen.backend]} · {formatLocalDateTime(chosen.firstAt)} 起）。</p>
          ) : segments.length > 1 ? (
            <p>@{seat.handle} 在本任务中有 {segments.length} 个模型执行段，请选择要评价的那一段。</p>
          ) : null}
          {!currentHasSegment && segments.length > 0 && (
            <p data-testid="user-field-record-current-hint">当前配置 {segmentLabel(seat.model)} 还没有可评价的执行记录。</p>
          )}
          {segments.length === 0 && !scanning && (
            <p data-testid="user-field-record-no-segment" className="text-warning-subtle-foreground">
              暂未找到 @{seat.handle} 可确定的模型执行段（需要该岗位有回合消息或已确认的实测记录），暂时无法评价。
            </p>
          )}
        </div>
      )}

      <div className="space-y-1">
        <Textarea
          value={summary} rows={3} disabled={busy} aria-label="评语" data-testid="user-field-record-summary"
          placeholder="例如：拆解清晰、派活节奏稳，但验收时对边界用例追问不够"
          onChange={(e) => setSummary(e.target.value)} className="rounded-lg text-ui leading-relaxed"
        />
        <div className={over ? 'text-right text-2xs text-destructive-subtle-foreground' : 'text-right text-2xs text-muted-foreground'}>
          {len}/{PROFILE_LIMITS.SUMMARY_MAX_LEN}
        </div>
      </div>

      <fieldset className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-muted-foreground">
        <legend className="mb-1">干扰因素（勾选后该记录不计入返工类指标）</legend>
        {FIELD_RECORD_CONFOUNDERS.map((c) => (
          <label key={c} className="inline-flex items-center gap-1">
            <input
              type="checkbox" className="size-3 accent-primary" disabled={busy} checked={confounders.includes(c)}
              onChange={(e) => setConfounders((prev) => (e.target.checked ? [...prev, c] : prev.filter((x) => x !== c)))}
            />
            {CONFOUNDER_LABEL[c]}
          </label>
        ))}
      </fieldset>

      {result && (
        <p role={result.ok ? 'status' : 'alert'} data-testid="user-field-record-result" className={result.ok ? 'text-xs text-success-subtle-foreground' : 'text-xs text-destructive-subtle-foreground'}>
          {result.text}
        </p>
      )}
      <div className="flex justify-end">
        <Button type="button" size="sm" disabled={busy || !trimmed || over || !seat || needsSegment} onClick={() => void submit()} data-testid="user-field-record-submit">
          {busy && <Loader2 className="size-3 animate-spin" />}记录评价
        </Button>
      </div>
    </div>
  );
}
