/**
 * Member avatars: Grok Bot characters (vendored ./grokbot, MIT). A member's shape and colour come from its
 * project avatar slot, so members of one project never look alike; the lead is a plain ball, black in the light
 * theme and white in the dark one.
 *
 * Avatars that show a live state (`runtime` or `mood` given) are animated bots whose state and expression follow
 * what the member is doing. Everything else (history rows, mentions, stacks) is a static drawing, so a long
 * timeline never runs dozens of animations; reduced-motion users always get the static drawing.
 */
import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { SeatRuntime } from '@swarmide/shared';
import GrokBot, { type GrokBotState } from './grokbot/grokbot.js';
import { useAppliedTheme } from './theme';

/** Member shapes: the library's picker shapes minus the lead's circle, ordered so neighbours differ clearly. */
const MEMBER_SHAPES = [
  'hexagon',
  'cloud',
  'drop',
  'flower',
  'triangle',
  'pill',
  'clover',
  'pentagon',
  'diamond',
  'pebble',
  'sparkle',
  'gear',
] as const;
/** Member colours (library palette names), ordered so neighbours contrast. 12 shapes × 9 colours: 36 unique looks. */
const MEMBER_COLORS = ['tangerine', 'blue', 'green', 'purple', 'pink', 'teal', 'orange', 'red', 'brown'] as const;

const isLead = (handle: string) => handle === '主控' || handle === '主理';

function fnv1aHash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Avatar slots of the project in view (`TaskSummary.avatarSlots`): handle → slot. Without a slot (no project in
 * view, unknown handle) the look falls back to a hash of the handle.
 */
const AvatarSlotsContext = createContext<Readonly<Record<string, number>> | null>(null);
export const AvatarSlotsProvider = AvatarSlotsContext.Provider;

export interface BotLook {
  shape: string;
  color: string | null;
  lead: boolean;
}

const lookAt = (n: number): BotLook => ({
  shape: MEMBER_SHAPES[n % MEMBER_SHAPES.length]!,
  color: MEMBER_COLORS[n % MEMBER_COLORS.length]!,
  lead: false,
});
const LOOK_COUNT = (MEMBER_SHAPES.length * MEMBER_COLORS.length) / 3; // lcm(12, 9) = 36 distinct looks

/**
 * Slot n: shape n mod 12 and colour n mod 9, so the first 36 members of a project never share both. A handle
 * without a slot (a proposed seat, a projectless chat) starts from its hash and skips looks the project's
 * numbered members already wear.
 */
function botLook(handle: string, slots: Readonly<Record<string, number>> | null | undefined): BotLook {
  const trimmed = handle.trim();
  if (isLead(trimmed)) return { shape: 'circle', color: null, lead: true };
  const slot = slots?.[trimmed];
  if (slot !== undefined) return lookAt(slot);
  const taken = new Set(Object.values(slots ?? {}).map((n) => n % LOOK_COUNT));
  let n = fnv1aHash(`bot:${trimmed}`) % LOOK_COUNT;
  for (let i = 0; i < LOOK_COUNT && taken.has(n); i++) n = (n + 1) % LOOK_COUNT;
  return lookAt(n);
}

/** What a live avatar is doing. Runtime states map onto the library's states; `done` and `listening` are moments. */
export type BotMood = 'idle' | 'working' | 'queued' | 'approval' | 'sleeping' | 'error' | 'done' | 'listening' | 'notify';

const MOOD_OF_RUNTIME: Record<SeatRuntime, BotMood> = {
  idle: 'idle',
  running: 'working',
  queued: 'queued',
  awaiting_approval: 'approval',
  quota_blocked: 'sleeping',
  interrupted: 'idle',
  failed: 'error',
};
const LIBRARY_STATE: Record<BotMood, GrokBotState> = {
  idle: 'idle',
  working: 'working',
  queued: 'typing',
  approval: 'alert',
  sleeping: 'sleeping',
  error: 'sad',
  done: 'done',
  listening: 'listening',
  notify: 'notify',
};
const MOOD_LABEL: Record<BotMood, string | undefined> = {
  idle: undefined,
  working: '运行中',
  queued: '排队中',
  approval: '等你审批',
  sleeping: '额度耗尽，等待重置',
  error: '出错',
  done: '刚完成',
  listening: '在听你说',
  notify: '有新消息',
};
/** How long the 「刚完成」 bounce lasts before the bot settles back to idle. */
const DONE_MS = 2600;

const motionQuery = () => (typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null);
function subscribeMotion(cb: () => void) {
  const q = motionQuery();
  q?.addEventListener('change', cb);
  return () => q?.removeEventListener('change', cb);
}
/** False in reduced-motion mode and where the platform cannot tell (tests). */
const useMotionAllowed = () =>
  useSyncExternalStore(
    subscribeMotion,
    () => {
      const q = motionQuery();
      return Boolean(q && !q.matches);
    },
    () => false,
  );

const libraryColor = (look: BotLook, dark: boolean) => (look.lead ? (dark ? 'white' : 'black') : look.color!);

/** Static drawing: the body outline and the two resting eyes, coloured by theme variables for the lead. */
function StaticBot({ look, size }: { look: BotLook; size: number }) {
  const [ax, ay, es] = GrokBot.SHAPES[look.shape]?.eye ?? [0.12, -0.16, 1];
  const cx = ax + 0.35 * 0.34 * es,
    cy = ay - 0.35 * 0.34 * es,
    gap = 0.36 * es,
    w = 0.15 * es,
    h = 0.4 * es;
  const body = look.lead ? 'var(--bot-lead)' : GrokBot.COLORS[look.color!];
  const eye = look.lead ? 'var(--bot-lead-eye)' : GrokBot.COLORS.white;
  return (
    <svg viewBox="-1.12 -1.12 2.24 2.24" width={size} height={size} overflow="visible" data-testid="seat-avatar-svg">
      <path d={GrokBot.shapePath(look.shape)} style={{ fill: body }} />
      {[cx - gap / 2, cx + gap / 2].map((x) => (
        <rect
          key={x}
          x={-w / 2}
          y={-h / 2}
          width={w}
          height={h}
          rx={w / 2}
          style={{ fill: eye }}
          transform={`translate(${x} ${cy}) rotate(-18)`}
        />
      ))}
    </svg>
  );
}

/** Animated bot driven by the library; created once per mount and steered through its setters. */
function LiveBot({ look, size, mood }: { look: BotLook; size: number; mood: BotMood }) {
  const host = useRef<HTMLSpanElement>(null);
  const bot = useRef<GrokBot | null>(null);
  const dark = useAppliedTheme() === 'dark';
  const initial = useRef({ look, size, mood, dark });

  useEffect(() => {
    const { look: l, size: s, mood: m, dark: d } = initial.current;
    const b = new GrokBot(host.current!, { shape: l.shape, color: libraryColor(l, d), size: s, state: LIBRARY_STATE[m] });
    host.current!.querySelector('svg')?.setAttribute('data-testid', 'seat-avatar-svg');
    b.intro();
    bot.current = b;
    return () => {
      b.destroy();
      bot.current = null;
    };
  }, []);
  useEffect(() => {
    bot.current?.setShape(look.shape);
  }, [look.shape]);
  useEffect(() => {
    bot.current?.setColor(libraryColor(look, dark));
  }, [look, dark]);
  useEffect(() => {
    bot.current?.setSize(size);
  }, [size]);
  useEffect(() => {
    if (bot.current && bot.current.state !== LIBRARY_STATE[mood]) bot.current.setState(LIBRARY_STATE[mood]);
  }, [mood]);

  return <span ref={host} className="inline-flex" style={{ width: size, height: size }} />;
}

/** Turns runtime changes into moods, adding the short 「刚完成」 moment when a running member goes idle. */
function useMood(runtime: SeatRuntime | undefined, mood: BotMood | undefined): BotMood {
  const base = mood ?? (runtime ? MOOD_OF_RUNTIME[runtime] : 'idle');
  const prev = useRef(base);
  const [celebrating, setCelebrating] = useState(false);
  useEffect(() => {
    const finished = prev.current === 'working' && base === 'idle';
    prev.current = base;
    if (!finished) return;
    setCelebrating(true);
    const t = setTimeout(() => setCelebrating(false), DONE_MS);
    return () => {
      clearTimeout(t);
      setCelebrating(false);
    };
  }, [base]);
  return base === 'idle' && celebrating ? 'done' : base;
}

/**
 * A member's avatar. Pass `runtime` (or `mood`) where the avatar should show what the member is doing; leave both
 * out for identity-only uses such as history rows and mentions.
 */
export function SeatAvatar({
  handle,
  size = 24,
  runtime,
  mood,
  className = '',
}: {
  handle: string;
  size?: number;
  runtime?: SeatRuntime;
  mood?: BotMood;
  className?: string;
}) {
  const slots = useContext(AvatarSlotsContext);
  const look = botLook(handle, slots);
  const live = runtime !== undefined || mood !== undefined;
  const current = useMood(runtime, mood);
  const motion = useMotionAllowed();
  return (
    <span
      data-avatar-shape={look.shape}
      data-avatar-state={current}
      title={MOOD_LABEL[current]}
      className={`inline-flex shrink-0 select-none ${className}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {live && motion ? <LiveBot look={look} size={size} mood={current} /> : <StaticBot look={look} size={size} />}
    </span>
  );
}

/**
 * Overlapping row of avatars. Bots are not round, so each avatar is cut out of the one before it by a left-side
 * outline in the background colour (`cutout`) instead of a circular ring.
 */
export function AvatarStack({
  handles,
  size = 16,
  cutout = 'var(--background)',
  overlap = 3,
}: {
  handles: readonly string[];
  size?: number;
  cutout?: string;
  overlap?: number;
}) {
  return (
    <span className="flex items-center">
      {handles.map((h, i) => (
        <span
          key={h}
          className="inline-flex"
          style={{ marginLeft: i === 0 ? 0 : -overlap, filter: i === 0 ? undefined : `drop-shadow(-1.5px 0 0 ${cutout})` }}
        >
          <SeatAvatar handle={h} size={size} />
        </span>
      ))}
    </span>
  );
}
