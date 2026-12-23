import { useMemo } from 'react';
import { useSwarmActions } from '../../store/SwarmContext';
import { useShallowSwarm } from '../useShallowSelector';
import { AvatarSlotsProvider, SeatAvatar } from '../../lib/avatars';

const LEAD_HANDLE = '主控';
const MAX_TEAM_AVATARS = 6;
const LEAD_SIZE = 64;
const MEMBER_SIZE = 48;

const normalizeDir = (dir: string | null | undefined): string | null => {
  const t = dir?.trim();
  return !t ? null : t === '/' ? '/' : t.replace(/\/+$/, '');
};

/** The project's last team, which the new task starts with. Hidden for a project without one and for pure chats. */
export function DraftTeamBar() {
  const { setRightPanelOpen } = useSwarmActions();
  const { draftConfig, draftMentionCandidates, tasks, rightPanelOpen } = useShallowSwarm((s) => ({
    draftConfig: s.draftConfig,
    draftMentionCandidates: s.draftMentionCandidates,
    tasks: s.tasks,
    rightPanelOpen: s.rightPanelOpen,
  }));

  const normDir = normalizeDir(draftConfig.projectDir);

  const { memberHandles, avatarSlots } = useMemo(() => {
    if (!normDir) return { memberHandles: [] as string[], avatarSlots: null as Readonly<Record<string, number>> | null };
    const matchingTasks = tasks
      .filter((t) => t.status !== 'archived' && normalizeDir(t.projectDir) === normDir)
      .sort((a, b) => b.updatedAt - a.updatedAt);

    const slots: Record<string, number> = {};
    for (const t of [...matchingTasks].reverse()) {
      if (t.avatarSlots) Object.assign(slots, t.avatarSlots);
    }

    const seen = new Set<string>();
    const handles: string[] = [];
    for (const c of draftMentionCandidates) {
      if (c.handle !== LEAD_HANDLE && !seen.has(c.handle)) {
        seen.add(c.handle);
        handles.push(c.handle);
      }
    }
    if (handles.length === 0) {
      for (const t of matchingTasks) {
        for (const h of t.memberHandles) {
          if (h !== LEAD_HANDLE && !seen.has(h)) {
            seen.add(h);
            handles.push(h);
          }
        }
      }
    }

    const slotOf = (h: string) => slots[h] ?? Number.MAX_SAFE_INTEGER;
    handles.sort((a, b) => slotOf(a) - slotOf(b));
    return {
      memberHandles: handles,
      avatarSlots: Object.keys(slots).length > 0 ? slots : null,
    };
  }, [normDir, tasks, draftMentionCandidates]);

  if (!normDir || memberHandles.length === 0) return null;

  const shown = memberHandles.slice(0, MAX_TEAM_AVATARS);
  const half = Math.ceil(shown.length / 2);
  const row = [...shown.slice(0, half), LEAD_HANDLE, ...shown.slice(half)];
  const overflow = memberHandles.length - shown.length;

  return (
    <div data-testid="draft-team-bar" className="flex justify-center select-none">
      <AvatarSlotsProvider value={avatarSlots}>
        <button
          type="button"
          onClick={() => setRightPanelOpen(!rightPanelOpen)}
          aria-label={`沿用上次的编队：${[LEAD_HANDLE, ...memberHandles].join('、')}`}
          title={`沿用上次的编队：${memberHandles.join('、')}`}
          className="flex cursor-pointer items-end gap-3.5 rounded-t-xl px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          {/* The team leans on the composer: each bot is cropped at its lower edge. */}
          {row.map((handle) => {
            const size = handle === LEAD_HANDLE ? LEAD_SIZE : MEMBER_SIZE;
            return (
              <span key={handle} className="overflow-hidden" style={{ height: Math.round(size * 0.74) }}>
                <SeatAvatar handle={handle} size={size} mood="idle" />
              </span>
            );
          })}
          {overflow > 0 && <span className="pb-2 text-xs text-muted-foreground tabular-nums">+{overflow}</span>}
        </button>
      </AvatarSlotsProvider>
    </div>
  );
}
