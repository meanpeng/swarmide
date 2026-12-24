import type {
  ContextUsage,
  Provenance,
  QuotaSnapshot,
  QuotaWindow,
  SeatId,
  StopReason,
  TaskActivityState,
  TaskActivityView,
  TaskWaitReason,
  TokenRate,
} from '@swarmide/shared';

export interface FormattedContextUsage {
  headline: string;
  detail: string;
  percent: number | null;
  isEstimated: boolean;
  isUnknown: boolean;
}
export interface FormattedTokenRate {
  text: string;
  isUnknown: boolean;
  isEstimated: boolean;
  basisLabel: string | null;
}
export interface QuotaPoolSummary {
  group: string | null;
  status: QuotaWindow['status'];
  label: string;
  usedFraction: number | null;
  provenance: Provenance;
}
type TaskStatusKind = 'running' | 'background' | 'interrupted' | 'attention' | 'error' | 'idle' | 'ended';
export interface TaskStatusInfo {
  kind: TaskStatusKind;
  label: string;
  dotClass: string;
}
export interface SeatStatusLine {
  kind: 'running' | 'compacting' | 'background' | 'queued' | 'awaiting' | 'quota' | 'failed' | 'interrupted' | 'idle';
  text: string;
  toneClass: string;
}

const clampPct = (fraction: number) => Math.max(0, Math.min(100, Math.round(fraction * 100)));
const approxPrefix = (estimated: boolean) => (estimated ? '≈ ' : '');

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) {
    const val = n / 1_000_000;
    return `${val % 1 === 0 ? val.toFixed(0) : val.toFixed(2).replace(/\.?0+$/, '')}M`;
  }
  if (n >= 1_000) {
    const val = n / 1_000;
    return `${val >= 100 ? val.toFixed(0) : val.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(Math.round(n));
}

export function formatContextUsage(ctx: ContextUsage | null): FormattedContextUsage {
  if (!ctx) return { headline: '—', detail: '首个回合前', percent: null, isEstimated: false, isUnknown: true };
  const hasUsed = ctx.usedTokens !== null && ctx.usedProvenance !== 'unknown';
  const hasWindow = ctx.windowTokens !== null && ctx.windowTokens > 0 && ctx.windowProvenance !== 'unknown';
  const isEstimated = ctx.usedProvenance === 'estimated' || ctx.windowProvenance === 'estimated';
  if (!hasWindow) {
    return {
      headline: '窗口未知',
      detail: hasUsed ? `${approxPrefix(ctx.usedProvenance === 'estimated')}${formatTokenCount(ctx.usedTokens!)} / 未知` : '未知',
      percent: null,
      isEstimated: ctx.usedProvenance === 'estimated',
      isUnknown: true,
    };
  }
  if (!hasUsed) {
    return {
      headline: '用量未知',
      detail: `未知 / ${formatTokenCount(ctx.windowTokens!)}`,
      percent: null,
      isEstimated: ctx.windowProvenance === 'estimated',
      isUnknown: true,
    };
  }
  const pct = clampPct(ctx.fraction ?? ctx.usedTokens! / ctx.windowTokens!);
  const prefix = approxPrefix(isEstimated);
  return {
    headline: `${prefix}已使用 ${pct}%`,
    detail: `${prefix}${formatTokenCount(ctx.usedTokens!)} / ${formatTokenCount(ctx.windowTokens!)}`,
    percent: pct,
    isEstimated,
    isUnknown: false,
  };
}

export function formatTokenRate(rate: TokenRate | null): FormattedTokenRate {
  if (!rate || rate.basis === 'unknown' || rate.tokensPerSecond === null || rate.provenance === 'unknown') {
    return { text: '—', isUnknown: true, isEstimated: false, basisLabel: null };
  }
  const isEstimated = rate.provenance === 'estimated';
  return {
    text: `${approxPrefix(isEstimated)}${Math.max(0, Math.round(rate.tokensPerSecond))} Token/s`,
    isUnknown: false,
    isEstimated,
    basisLabel: rate.basis === 'turn_avg' ? '回合均速' : isEstimated ? '实时估算' : '实时',
  };
}

export function formatQuotaWindowLabel(win: QuotaWindow): string {
  if (typeof win.windowMinutes === 'number' && win.windowMinutes > 0) {
    if (win.windowMinutes % 1440 === 0) return `${win.windowMinutes / 1440} 天窗口`;
    if (win.windowMinutes % 60 === 0) return `${win.windowMinutes / 60} 小时窗口`;
    return `${win.windowMinutes} 分钟窗口`;
  }
  const lower = win.name.toLowerCase();
  if (lower === 'five_hour' || lower.includes('5h')) return '5 小时窗口';
  if (lower === 'seven_day' || lower.includes('weekly') || lower.includes('7d')) return '7 天窗口';
  if (lower === 'primary') return '主窗口（时长未知）';
  if (lower === 'secondary') return '次窗口（时长未知）';
  return `${win.name}（时长未知）`;
}

export function formatQuotaRemaining(win: QuotaWindow, provenance: Provenance = 'reported'): string {
  if (provenance === 'unknown' || win.usedFraction === null) return '未知';
  return `${approxPrefix(provenance === 'estimated')}剩余 ${clampPct(1 - win.usedFraction)}%`;
}

const QUOTA_STALE_MS = 30 * 60_000;

/** 额度超过半小时没刷新时给出数据时间（刷新失败会沿用缓存）；`fetchedAt` 缺省或仍新鲜返回 null。 */
export function formatQuotaStaleness(fetchedAt: number): string | null {
  if (!fetchedAt || Date.now() - fetchedAt <= QUOTA_STALE_MS) return null;
  const d = new Date(fetchedAt);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `数据截至 ${d.getMonth() + 1} 月 ${d.getDate()} 日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatResetTime(resetsAt: number | null): string {
  if (!resetsAt) return '重置时间未知';
  const diffMs = resetsAt - Date.now();
  if (diffMs <= 0) return '即将重置';
  const mins = Math.round(diffMs / 60_000);
  if (mins < 60) return `${mins} 分钟后重置`;
  const hours = Math.floor(mins / 60),
    remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours} 小时 ${remMins} 分后重置` : `${hours} 小时后重置`;
  const days = Math.floor(hours / 24),
    remHours = hours % 24;
  return remHours > 0 ? `${days} 天 ${remHours} 小时后重置` : `${days} 天后重置`;
}

const UNKNOWN_POOL: QuotaPoolSummary = { group: null, status: 'unknown', label: '额度未知', usedFraction: null, provenance: 'unknown' };

function summarizeSingleSnapshot(snap: QuotaSnapshot): QuotaPoolSummary {
  if (snap.provenance === 'unknown' || !snap.windows.length) return { ...UNKNOWN_POOL, group: snap.group, provenance: snap.provenance };
  const exhausted = snap.windows.find((w) => w.status === 'exhausted');
  if (exhausted) {
    return {
      group: snap.group,
      status: 'exhausted',
      label: `${approxPrefix(snap.provenance === 'estimated')}耗尽 · ${formatResetTime(exhausted.resetsAt)}`,
      usedFraction: 1,
      provenance: snap.provenance,
    };
  }
  const primary = snap.windows[0];
  if (!primary || primary.usedFraction === null) return { ...UNKNOWN_POOL, group: snap.group, provenance: snap.provenance };
  return {
    group: snap.group,
    status: primary.status,
    label: `${formatQuotaWindowLabel(primary)} ${formatQuotaRemaining(primary, snap.provenance)}`,
    usedFraction: primary.usedFraction,
    provenance: snap.provenance,
  };
}

export function summarizeBackendQuotaPools(snapshots: QuotaSnapshot[], backend: QuotaSnapshot['backend']): QuotaPoolSummary[] {
  const matching = snapshots.filter((s) => s.backend === backend);
  return matching.length ? matching.map(summarizeSingleSnapshot) : [UNKNOWN_POOL];
}

export function summarizeBackendQuota(snapshots: QuotaSnapshot[], backend: QuotaSnapshot['backend'], modelId?: string): QuotaPoolSummary {
  const matching = snapshots.filter((s) => s.backend === backend);
  if (!matching.length) return UNKNOWN_POOL;
  if (matching.length === 1) return summarizeSingleSnapshot(matching[0]!);
  if (modelId) {
    const lower = modelId.toLowerCase();
    const matched = matching.find((s) => {
      const g = (s.group ?? '').toLowerCase();
      return lower.includes('gemini')
        ? g.includes('gemini')
        : (lower.includes('claude') || lower.includes('gpt')) && (g.includes('claude') || g.includes('gpt') || g.includes('3p'));
    });
    if (matched) return summarizeSingleSnapshot(matched);
  }
  const pools = matching.map(summarizeSingleSnapshot);
  const allExhausted = pools.every((p) => p.status === 'exhausted');
  const anyWarning = pools.some((p) => p.status === 'warning' || p.status === 'exhausted');
  return {
    group: null,
    status: allExhausted ? 'exhausted' : anyWarning ? 'warning' : 'allowed',
    label: pools.map((p) => (p.group ? `${p.group}: ${p.label}` : p.label)).join(' · '),
    usedFraction: null,
    provenance: pools.some((p) => p.provenance === 'estimated') ? 'estimated' : 'reported',
  };
}

export function formatRelativeTime(ts: number, now: number = Date.now()): string {
  const diff = now - ts;
  if (!Number.isFinite(diff) || diff < 60_000) return '刚刚';
  const units: [number, string][] = [
    [60, '分钟'],
    [24, '小时'],
    [30, '天'],
    [12, '个月'],
  ];
  let val = Math.floor(diff / 60_000);
  for (const [limit, unit] of units) {
    if (val < limit) return `${val} ${unit}前`;
    val = Math.floor(val / limit);
  }
  return `${val} 年前`;
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total} 秒`;
  const mins = Math.floor(total / 60);
  return mins < 60 ? `${mins} 分 ${total % 60} 秒` : `${Math.floor(mins / 60)} 小时 ${mins % 60} 分`;
}

export function formatClockTime(ts: number, now: number = Date.now()): string {
  const d = new Date(ts),
    n = new Date(now);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

export const backgroundLabel = (count: number): string => `后台运行 ${count} 项`;

const TASK_STATUS: Record<Exclude<TaskActivityState, 'background'>, TaskStatusInfo> = {
  running: { kind: 'running', label: '运行中', dotClass: 'bg-success animate-pulse' },
  checking: { kind: 'running', label: '交付检查中', dotClass: 'bg-success animate-pulse' },
  needs_user: { kind: 'attention', label: '等你处理', dotClass: 'bg-warning' },
  quota_blocked: { kind: 'error', label: '额度受阻', dotClass: 'bg-destructive' },
  failed: { kind: 'error', label: '出错', dotClass: 'bg-destructive' },
  host_interrupted: { kind: 'interrupted', label: '应用重启，运行被中断', dotClass: 'bg-warning' },
  paused: { kind: 'idle', label: '已暂停', dotClass: 'bg-faint-foreground' },
  completed: { kind: 'ended', label: '已结束', dotClass: 'bg-faint-foreground' },
  stalled: { kind: 'idle', label: '派工未完成，没有成员在工作', dotClass: 'bg-faint-foreground' },
  idle: { kind: 'idle', label: '空闲', dotClass: 'bg-faint-foreground' },
};

/** 侧栏状态点。`activityState` 由内核给出；出错成员和待办即使任务仍在运行也优先提示。 */
export function deriveTaskStatus(input: {
  activityState: TaskActivityState;
  backgroundTaskCount?: number;
  /** 本机已收到实时输出，但任务摘要尚未到达。 */
  streaming?: boolean;
  pendingCount: number;
  hasError?: boolean;
}): TaskStatusInfo {
  const state = input.activityState;
  if (input.hasError)
    return state === 'quota_blocked' || state === 'failed' ? TASK_STATUS[state] : { ...TASK_STATUS.failed, label: '有成员出错或额度受阻' };
  if (input.pendingCount > 0) return TASK_STATUS.needs_user;
  if (input.streaming) return TASK_STATUS.running;
  return state === 'background'
    ? { kind: 'background', label: backgroundLabel(input.backgroundTaskCount ?? 0), dotClass: 'border border-success bg-transparent' }
    : TASK_STATUS[state];
}

const WAIT_TEXT: Record<TaskWaitReason, string> = { work: '实现', rework: '修改', check: '的交付检查', review: '审查', reply: '回复' };

const LEAD_STOP_TEXT: Record<StopReason, string> = {
  end_turn: '本轮已完成，等你回复',
  interrupted: '本轮已停止，等你回复',
  max_tokens: '回复达到长度上限后停止，等你回复',
  refusal: '模型拒绝了本轮请求，等你回复',
  error: '上一轮因错误结束，等你回复',
  quota_exhausted: '上一轮因额度用尽结束，等你回复',
};

/** 主线底部的一句话：主控在等谁，或任务为什么停了。决定卡和恢复横幅已说明的原因返回 null，不重复。 */
export function describeTaskActivity(
  activity: TaskActivityView,
  lead: { id: SeatId; busy: boolean },
  handleOf: (id: SeatId) => string | undefined,
  now: number = Date.now(),
): string | null {
  const parts: string[] = [];
  const compactingSince = activity.compacting[lead.id];
  if (compactingSince) parts.push(`主控${compactingLabel(compactingSince, now)}`);
  const background = activity.background[lead.id];
  if (background && !lead.busy) parts.push(`主控${backgroundLabel(background)}`);
  const waits = activity.waitingFor.flatMap((w) => {
    const handle = handleOf(w.seatId);
    return handle ? [`@${handle} ${WAIT_TEXT[w.reason]}`] : [];
  });
  if (waits.length > 0) parts.push(`等待 ${[...new Set(waits)].join('、')}`);
  if (parts.length > 0) return parts.join(' · ');
  if (activity.state === 'stalled') return `有 ${activity.openAssignments} 项派工未完成，但没有成员在工作`;
  if (activity.state === 'paused') return '任务已暂停，发消息可继续';
  if (activity.state === 'idle' && activity.leadStopReason) return LEAD_STOP_TEXT[activity.leadStopReason];
  return null;
}

const STATIC_SEAT_STATUS: Record<'awaiting_approval' | 'failed' | 'interrupted' | 'idle', SeatStatusLine> = {
  awaiting_approval: { kind: 'awaiting', text: '等你审批', toneClass: 'text-warning-subtle-foreground' },
  failed: { kind: 'failed', text: '出错', toneClass: 'text-destructive-subtle-foreground' },
  interrupted: { kind: 'interrupted', text: '已中断', toneClass: 'text-muted-foreground' },
  idle: { kind: 'idle', text: '空闲', toneClass: 'text-muted-foreground' },
};

/** 引擎不上报压缩百分比，只能给已用时长。 */
export const compactingLabel = (since: number, now: number): string => `正在压缩上下文 · ${formatElapsed(now - since)}`;

export function deriveSeatStatusLine(input: {
  runtime: 'idle' | 'queued' | 'running' | 'awaiting_approval' | 'quota_blocked' | 'interrupted' | 'failed';
  statusReason?: string | null;
  runningSince?: number | null;
  now?: number;
  quotaResetsAt?: number | null;
  /** 回合结束后仍在运行的后台命令数；null 表示该后端不上报。 */
  background?: number | null;
  /** 正在压缩上下文时的开始时间。 */
  compactingSince?: number | null;
}): SeatStatusLine {
  const now = input.now ?? Date.now();
  if (input.compactingSince)
    return { kind: 'compacting', text: `压缩中 · ${formatElapsed(now - input.compactingSince)}`, toneClass: 'text-info-subtle-foreground' };
  if (input.runtime === 'running') {
    return {
      kind: 'running',
      text: input.runningSince ? `运行中 · ${formatElapsed(now - input.runningSince)}` : '运行中',
      toneClass: 'text-success-subtle-foreground',
    };
  }
  if (input.runtime === 'queued')
    return { kind: 'queued', text: input.statusReason ?? '排队等待中', toneClass: 'text-info-subtle-foreground' };
  if (input.runtime === 'quota_blocked') {
    return {
      kind: 'quota',
      text:
        input.quotaResetsAt && input.quotaResetsAt > now
          ? `额度受阻（预计 ${formatClockTime(input.quotaResetsAt, now)} 恢复）`
          : '额度受阻',
      toneClass: 'text-destructive-subtle-foreground',
    };
  }
  if (input.runtime === 'idle' && input.background)
    return { kind: 'background', text: backgroundLabel(input.background), toneClass: 'text-success-subtle-foreground' };
  return STATIC_SEAT_STATUS[input.runtime];
}

export function formatTokenRateForRuntime(rate: TokenRate | null, _isRunning: boolean): FormattedTokenRate | null {
  const f = formatTokenRate(rate);
  return f.isUnknown ? null : f;
}
