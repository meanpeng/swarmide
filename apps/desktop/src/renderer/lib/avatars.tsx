import type { ReactNode } from 'react';
import type { BackendKind, Effort, PermissionProfile, SeatLifecycle, SeatRuntime } from '@swarmide/shared';

type BotShape = 'circle' | 'blob' | 'squircle' | 'pill' | 'triangle' | 'hexagon' | 'cloud' | 'teardrop';
type BotState = 'idle' | 'working' | 'waiting' | 'thinking' | 'blocked';

/** Bodies in a 32-unit box; `fill` is the member's colour variable. */
const BODY: Record<BotShape, (fill: string) => ReactNode> = {
  circle: (fill) => <circle cx="16" cy="16" r="15" style={{ fill }} />,
  blob: (fill) => <path d="M16 3.5c8.2 0 14.5 4.6 14.5 12.2S24.6 29 15.4 29 1.5 23.6 1.5 16.4 7.8 3.5 16 3.5z" style={{ fill }} />,
  squircle: (fill) => <rect x="2" y="2" width="28" height="28" rx="9" style={{ fill }} />,
  pill: (fill) => <rect x="1" y="7" width="30" height="18" rx="9" style={{ fill }} />,
  triangle: (fill) => <path d="M16 3.5c1.5 0 2.8.8 3.6 2.1l10.2 17.6c1.6 2.8-.4 6.3-3.6 6.3H5.8c-3.2 0-5.2-3.5-3.6-6.3L12.4 5.6c.8-1.3 2.1-2.1 3.6-2.1z" style={{ fill }} />,
  hexagon: (fill) => <path d="M16 3l11.3 6.5v13L16 29 4.7 22.5v-13z" style={{ fill, stroke: fill }} strokeWidth="3" strokeLinejoin="round" />,
  cloud: (fill) => (
    <g style={{ fill }}>
      <circle cx="10" cy="17" r="7.5" /><circle cx="18.5" cy="11.5" r="8" /><circle cx="24.5" cy="19" r="6.5" /><rect x="4" y="17" width="25" height="10" rx="5" />
    </g>
  ),
  teardrop: (fill) => <path d="M16 2.5c5.2 6.2 11.5 11.4 11.5 17.7a11.5 11.5 0 0 1-23 0C4.5 13.9 10.8 8.7 16 2.5z" style={{ fill }} />,
};
/** Where the left eye sits on each body. */
const EYE_ANCHOR: Record<BotShape, [number, number]> = {
  circle: [14, 8], blob: [14, 8.5], squircle: [14, 8], pill: [15, 10.5], triangle: [12.5, 13], hexagon: [13.5, 9.5], cloud: [14.5, 7.5], teardrop: [13, 13],
};
const MEMBER_SHAPES: readonly BotShape[] = ['squircle', 'hexagon', 'blob', 'teardrop', 'cloud', 'circle', 'triangle', 'pill'];
const MEMBER_COLORS = 7;

function fnv1aHash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

const isLead = (handle: string) => handle === '主控' || handle === '主理';

function botLook(handle: string): { shape: BotShape; body: string; eye: string } {
  const trimmed = handle.trim();
  if (isLead(trimmed)) return { shape: 'circle', body: 'var(--bot-lead)', eye: 'var(--bot-lead-eye)' };
  const h = fnv1aHash(`bot:${trimmed}`);
  return { shape: MEMBER_SHAPES[h % MEMBER_SHAPES.length]!, body: `var(--bot-${1 + (Math.floor(h / MEMBER_SHAPES.length) % MEMBER_COLORS)})`, eye: 'var(--bot-eye)' };
}

const STATE_OF: Partial<Record<SeatRuntime, BotState>> = {
  running: 'working', queued: 'thinking', awaiting_approval: 'waiting', quota_blocked: 'waiting', failed: 'blocked',
};
const STATE_LABEL: Record<BotState, string> = { idle: '空闲', working: '运行中', thinking: '排队中', waiting: '等你处理', blocked: '出错' };

/** Two capsule eyes; the member's state is told by the eyes alone. */
function BotEyes({ state, shape, eye }: { state: BotState; shape: BotShape; eye: string }) {
  const [ex, ey] = EYE_ANCHOR[shape];
  if (state === 'blocked') {
    return <><rect x={ex + 2.5} y={ey - 1.5} width="4" height="9.5" rx="2" style={{ fill: eye }} /><circle cx={ex + 4.5} cy={ey + 11} r="2.2" style={{ fill: eye }} /></>;
  }
  const dy = state === 'idle' ? 3.5 : state === 'waiting' ? -2.5 : 0;
  const dx = state === 'thinking' ? -3 : 0;
  const h = state === 'idle' ? 4 : 8;
  return (
    <>
      {[ex + dx, ex + dx + 6].map((x) => (
        <rect key={x} x={x} y={ey + dy} width="4" height={h} rx="2" style={{ fill: eye }} transform={`rotate(14 ${x + 2} ${ey + dy + h / 2})`} />
      ))}
    </>
  );
}

/**
 * Member avatar in the Grok-Bot style: a solid shape with two white capsule eyes. Shape and colour come from
 * the handle; colours are theme variables, so the lead is a black ball in light mode and a white one in dark.
 */
export function SeatAvatar({ handle, size = 24, runtime, className = '' }: {
  handle: string; size?: number; runtime?: SeatRuntime; className?: string;
}) {
  const { shape, body, eye } = botLook(handle);
  const state = (runtime && STATE_OF[runtime]) ?? 'idle';
  return (
    <span data-avatar-shape={shape} data-avatar-state={state} title={state === 'idle' ? undefined : STATE_LABEL[state]} className={`inline-flex shrink-0 select-none ${className}`} style={{ width: size, height: size }} aria-hidden="true">
      <svg viewBox="0 0 32 32" width={size} height={size} overflow="visible" data-testid="seat-avatar-svg">
        {BODY[shape](body)}
        <BotEyes state={state} shape={shape} eye={eye} />
      </svg>
    </span>
  );
}

export function seatInitials(handle: string): string {
  const trimmed = handle.trim();
  if (!trimmed) return '?';
  const segments = trimmed.split(/[-_\s.]+/).filter(Boolean);
  const isLatin = (s: string) => /^[A-Za-z0-9]/.test(s);
  if (segments.length > 1 && isLatin(segments[0]!) && isLatin(segments.at(-1)!)) {
    return (segments[0]![0]! + segments.at(-1)![0]!).toUpperCase();
  }
  const first = Array.from(trimmed)[0]!;
  return isLatin(first) ? first.toUpperCase() : first;
}

export function BackendIcon({ backend, size = 14 }: { backend: BackendKind; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className="shrink-0">
      {backend === 'claude-code' ? (
        <path d="M8 1.75V14.25M2.6 4.85L13.4 11.15M13.4 4.85L2.6 11.15" stroke="var(--brand-claude)" strokeWidth="1.9" strokeLinecap="round" />
      ) : backend === 'codex' ? (
        <>
          <rect x="2" y="2" width="12" height="12" rx="3.5" stroke="var(--foreground)" strokeWidth="1.5" />
          <path d="M5.5 6.2L7.5 8L5.5 9.8M8.7 9.8H10.8" stroke="var(--foreground)" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </>
      ) : (
        <>
          <path d="M8 2L13.5 12.6H2.5L8 2Z" stroke="var(--brand-antigravity)" strokeWidth="1.5" strokeLinejoin="round" />
          <circle cx="8" cy="9.4" r="1.5" fill="var(--brand-antigravity)" />
        </>
      )}
    </svg>
  );
}

const MODEL_SHORT_NAMES: Record<string, string> = {
  'claude-opus-5-5': 'Opus 5.5', 'claude-sonnet-5-5': 'Sonnet 5.5', 'claude-haiku-5-5': 'Haiku 5.5', 'claude-sonnet-4-6': 'Sonnet 4.6',
  'gpt-6.2-astra': 'GPT-6.2-Astra', 'gpt-6.2-sol': 'GPT-6.2-Sol',
  'gemini-4-neon': 'Gemini 4 Neon', 'gemini-4-neon-high': 'Gemini 4 Neon', 'gemini-4-neon-medium': 'Gemini 4 Neon',
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen', 'gemini-4-hydrogen-medium': 'Gemini 4 Hydrogen', 'gemini-4-hydrogen-high': 'Gemini 4 Hydrogen',
  'gemini-4-carbon': 'Gemini 4 Carbon',
};
export const formatModelShortName = (modelId: string): string => MODEL_SHORT_NAMES[modelId] ?? modelId;

const EFFORT_LABELS: Record<Effort, string> = { none: '', low: '低', medium: '中等', high: '高', xhigh: '极高', max: '最大', ultra: 'Ultra' };
export const formatEffortLabel = (effort: Effort | null): string => (!effort || effort === 'none' ? '' : EFFORT_LABELS[effort] ?? effort);

const PERMISSION_LABELS: Record<PermissionProfile, string> = { read_only: '只读模式', ask: '每次确认', auto_edit: '自动编辑', full_access: '完全放行' };
export const formatPermissionLabel = (profile: PermissionProfile): string => PERMISSION_LABELS[profile];

const RUNTIME_STYLES: Record<SeatRuntime, { text: string; dotClass: string; badgeClass: string }> = {
  running: { text: '运行中', dotClass: 'bg-success animate-pulse', badgeClass: 'bg-success-subtle text-success-subtle-foreground border-success-line' },
  queued: { text: '排队中', dotClass: 'bg-info', badgeClass: 'bg-info-subtle text-info-subtle-foreground border-info-line' },
  awaiting_approval: { text: '待审批', dotClass: 'bg-warning', badgeClass: 'bg-warning-subtle text-warning-subtle-foreground border-warning-line' },
  quota_blocked: { text: '额度耗尽', dotClass: 'bg-destructive', badgeClass: 'bg-destructive-subtle text-destructive-subtle-foreground border-destructive-line' },
  interrupted: { text: '已中断', dotClass: 'bg-muted-foreground', badgeClass: 'bg-muted text-muted-foreground border-border' },
  failed: { text: '异常', dotClass: 'bg-destructive', badgeClass: 'bg-destructive-subtle text-destructive-subtle-foreground border-destructive-line' },
  idle: { text: '空闲', dotClass: 'bg-faint-foreground', badgeClass: 'bg-secondary text-muted-foreground border-border' },
};
export const formatRuntimeLabel = (runtime: SeatRuntime) => RUNTIME_STYLES[runtime] ?? RUNTIME_STYLES.idle;

const LIFECYCLE_LABELS: Record<SeatLifecycle, string> = {
  proposed: '待批准', approved: '已批准', provisioning: '准备环境中', failed_provisioning: '初始化失败', active: '在岗', dismissed: '已解雇',
};
export const formatLifecycleLabel = (lifecycle: SeatLifecycle): string => LIFECYCLE_LABELS[lifecycle];

export function shortenPath(absPath: string): { folderName: string; displayPath: string } {
  const normalized = absPath.replace(/\/+$/, '');
  return { folderName: normalized.split('/').at(-1) || normalized, displayPath: normalized.replace(/^\/Users\/[^/]+/, '~') };
}
