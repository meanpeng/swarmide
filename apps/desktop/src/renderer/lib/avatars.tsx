import type { BackendKind, Effort, PermissionProfile, SeatLifecycle, SeatRuntime } from '@swarmide/shared';

interface AvatarPalette {
  bg: string;
  fg: string;
  ring: string;
  accent: string;
}

export type SeatAvatarShape = 'squircle' | 'circle';

const PALETTES: AvatarPalette[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((slot) => ({
  bg: `var(--avatar-${slot}-bg)`,
  fg: `var(--avatar-${slot}-fg)`,
  ring: `var(--avatar-${slot}-ring)`,
  accent: `var(--avatar-${slot}-accent)`,
}));

const NAMED_PALETTE_INDEX: Record<string, number> = {
  点子王: 1, 后端大师: 0, 审查官: 2, 前端设计师: 3, 文案高手: 4, 调研员: 5, 项目经理: 7, 主控: 6, 主理: 6, 动效验测: 10,
};

// 12 distinct 7x7 symmetric pixel monster sprites:
// 0 = empty, 1 = fg (body), 2 = white (eyes/highlight), 3 = accent (ears/antenna/crown/feet)
const PIXEL_SPRITES: readonly (readonly string[])[] = [
  ['0300030', '0011100', '0111110', '1121211', '1111111', '0101010', '1000001'], // 0: twin-antenna invader
  ['3000003', '3111113', '1111111', '1211121', '1113111', '0111110', '0010100'], // 1: cat-eared bot
  ['0303030', '0333330', '0111110', '1121211', '1111111', '0112110', '0100010'], // 2: crowned lead
  ['0033300', '0111110', '1122211', '1213121', '1111111', '0111110', '0100010'], // 3: visor owl
  ['0011100', '0111110', '3121213', '3111113', '0113110', '0011100', '0100010'], // 4: winged alien
  ['0003000', '0013100', '0111110', '1122211', '1111111', '0111110', '0101010'], // 5: single-antenna bot
  ['0011100', '0111110', '1121211', '1111111', '1111111', '1313131', '1010101'], // 6: ghost/jellyfish
  ['0300030', '1311131', '1111111', '1211121', '0112110', '0111110', '0010100'], // 7: horned imp
  ['0033300', '0311130', '3111113', '3121213', '0111110', '0113110', '0010100'], // 8: headphone DJ
  ['3000003', '3011103', '1111111', '1121211', '0111110', '0101010', '1000001'], // 9: crab claw
  ['0300030', '0300030', '0111110', '1121211', '1113111', '0111110', '0100010'], // 10: bunny buddy
  ['0003000', '0011100', '0111110', '3121213', '0111110', '0013100', '0100010'], // 11: star cyber critter
];

function fnv1aHash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function hashHandle(handle: string): number {
  if (NAMED_PALETTE_INDEX[handle] !== undefined) return NAMED_PALETTE_INDEX[handle]!;
  return fnv1aHash(handle) % PALETTES.length;
}

function spriteIndexForHandle(handle: string): number {
  const trimmed = handle.trim();
  if (trimmed === '主控' || trimmed === '主理') return 2;
  return fnv1aHash(`sprite:${trimmed}`) % PIXEL_SPRITES.length;
}

export function seatInitials(handle: string): string {
  const trimmed = handle.trim();
  if (!trimmed) return '?';
  const segments = trimmed.split(/[-_\s.]+/).filter(Boolean);
  const isLatin = (s: string) => /^[A-Za-z0-9]/.test(s);
  if (segments.length > 1 && isLatin(segments[0]!) && isLatin(segments[segments.length - 1]!)) {
    return (segments[0]![0]! + segments[segments.length - 1]![0]!).toUpperCase();
  }
  const first = Array.from(trimmed)[0]!;
  return isLatin(first) ? first.toUpperCase() : first;
}

export function getSeatPalette(handle: string): AvatarPalette {
  return PALETTES[hashHandle(handle)] ?? PALETTES[0]!;
}

export function SeatAvatar({
  handle,
  size = 24,
  runtime,
  glyph = true,
  shape = 'squircle',
  className = '',
}: {
  handle: string;
  size?: number;
  runtime?: SeatRuntime;
  glyph?: boolean;
  shape?: SeatAvatarShape;
  className?: string;
}) {
  const palette = getSeatPalette(handle);
  const grid = PIXEL_SPRITES[spriteIndexForHandle(handle)]!;
  // 温和放大带图案的头像尺寸（+2~+4px），不破坏顶栏/卡片等紧凑容器布局
  const displaySize = !glyph || size <= 12 ? size : size <= 22 ? size + 2 : size + 4;
  const fontSizeClass = size <= 22 ? 'text-2xs' : size <= 28 ? 'text-xs' : size <= 36 ? 'text-sm' : 'text-base';
  const showPulse = runtime === 'running' || runtime === 'queued';
  const showWarn = runtime === 'awaiting_approval' || runtime === 'quota_blocked' || runtime === 'failed';
  const dotSizeClass = displaySize <= 18 ? 'h-1.5 w-1.5' : 'h-2 w-2';
  const radiusClass = shape === 'circle' || !glyph ? 'rounded-full' : 'rounded-[28%]';
  const cell = shape === 'circle' ? 2.85 : 3.1;
  const origin = 16 - (7 * cell) / 2;

  return (
    <span
      data-avatar-shape={shape}
      className={`relative inline-flex shrink-0 items-center justify-center font-semibold select-none ${radiusClass} ${fontSizeClass} ${className}`}
      style={{
        width: displaySize,
        height: displaySize,
        backgroundColor: glyph ? palette.bg : palette.accent,
        color: palette.fg,
        boxShadow: glyph ? `inset 0 0 0 1px ${palette.ring}` : '0 0 0 1.5px var(--sidebar)',
      }}
      aria-hidden="true"
    >
      {glyph && (
        <svg viewBox="0 0 32 32" fill="none" className="relative z-10 h-full w-full" data-testid="pixel-monster-svg">
          {grid.map((row, r) =>
            Array.from(row).map((ch, c) => {
              if (ch === '0') return null;
              const fill = ch === '2' ? '#ffffff' : ch === '3' ? palette.accent : palette.fg;
              return (
                <rect
                  key={`${r}-${c}`}
                  x={origin + c * cell}
                  y={origin + r * cell}
                  width={cell + 0.08}
                  height={cell + 0.08}
                  fill={fill}
                  shapeRendering="crispEdges"
                />
              );
            }),
          )}
        </svg>
      )}
      {showPulse && (
        <span className={`absolute -bottom-0.5 -right-0.5 z-20 ${dotSizeClass} rounded-full bg-success ring-1 ring-background animate-pulse`} title="运行中" />
      )}
      {!showPulse && showWarn && (
        <span
          className={`absolute -bottom-0.5 -right-0.5 z-20 ${dotSizeClass} rounded-full ring-1 ring-background ${runtime === 'awaiting_approval' ? 'bg-warning' : 'bg-destructive'}`}
          title={runtime === 'awaiting_approval' ? '待审批' : '需处理'}
        />
      )}
    </span>
  );
}

export function BackendIcon({ backend, size = 14 }: { backend: BackendKind; size?: number }) {
  if (backend === 'claude-code') {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className="shrink-0">
        <path d="M8 1.75V14.25M2.6 4.85L13.4 11.15M13.4 4.85L2.6 11.15" stroke="#D97757" strokeWidth="1.9" strokeLinecap="round" />
      </svg>
    );
  }
  if (backend === 'codex') {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className="shrink-0">
        <rect x="2" y="2" width="12" height="12" rx="3.5" stroke="#1F2328" strokeWidth="1.5" />
        <path d="M5.5 6.2L7.5 8L5.5 9.8M8.7 9.8H10.8" stroke="#1F2328" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className="shrink-0">
      <path d="M8 2L13.5 12.6H2.5L8 2Z" stroke="#3B82F6" strokeWidth="1.5" strokeLinejoin="round" />
      <circle cx="8" cy="9.4" r="1.5" fill="#3B82F6" />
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
  running: { text: '运行中', dotClass: 'bg-success animate-pulse', badgeClass: 'bg-success/10 text-success-subtle-foreground border-success/25' },
  queued: { text: '排队中', dotClass: 'bg-info', badgeClass: 'bg-info/10 text-info-subtle-foreground border-info/25' },
  awaiting_approval: { text: '待审批', dotClass: 'bg-warning', badgeClass: 'bg-warning/10 text-warning-subtle-foreground border-warning/25' },
  quota_blocked: { text: '额度耗尽', dotClass: 'bg-destructive', badgeClass: 'bg-destructive/10 text-destructive-subtle-foreground border-destructive/25' },
  interrupted: { text: '已中断', dotClass: 'bg-muted-foreground/60', badgeClass: 'bg-muted text-muted-foreground border-border' },
  failed: { text: '异常', dotClass: 'bg-destructive', badgeClass: 'bg-destructive/10 text-destructive-subtle-foreground border-destructive/25' },
  idle: { text: '空闲', dotClass: 'bg-muted-foreground/35', badgeClass: 'bg-secondary text-muted-foreground border-border' },
};
export const formatRuntimeLabel = (runtime: SeatRuntime) => RUNTIME_STYLES[runtime] ?? RUNTIME_STYLES.idle;

const LIFECYCLE_LABELS: Record<SeatLifecycle, string> = {
  proposed: '待批准', approved: '已批准', provisioning: '准备环境中', failed_provisioning: '初始化失败', active: '在岗', dismissed: '已解雇',
};
export const formatLifecycleLabel = (lifecycle: SeatLifecycle): string => LIFECYCLE_LABELS[lifecycle];

export function shortenPath(absPath: string): { folderName: string; displayPath: string } {
  const normalized = absPath.replace(/\/+$/, '');
  const parts = normalized.split('/');
  return { folderName: parts[parts.length - 1] || normalized, displayPath: normalized.replace(/^\/Users\/[^/]+/, '~') };
}
