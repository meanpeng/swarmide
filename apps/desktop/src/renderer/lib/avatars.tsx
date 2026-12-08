import type { BackendKind, Effort, PermissionProfile, SeatLifecycle, SeatRuntime } from '@swarmide/shared';

export { AvatarSlotsProvider, AvatarStack, SeatAvatar, type BotMood } from './seatAvatar';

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
