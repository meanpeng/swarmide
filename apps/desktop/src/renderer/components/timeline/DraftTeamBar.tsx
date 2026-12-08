import { useMemo } from 'react';
import { useSwarmActions } from '../../store/SwarmContext';
import { useShallowSwarm } from '../useShallowSelector';
import { AvatarSlotsProvider, AvatarStack, shortenPath } from '../../lib/avatars';

const LEAD_HANDLE = '主控';
const MAX_TEAM_AVATARS = 5;

const normalizeDir = (dir: string | null | undefined): string | null => {
  const t = dir?.trim();
  return !t ? null : t === '/' ? '/' : t.replace(/\/+$/, '');
};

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

  const { folderName } = shortenPath(normDir);
  const shownMembers = memberHandles.slice(0, MAX_TEAM_AVATARS);
  const overflow = memberHandles.length - shownMembers.length;

  return (
    <div data-testid="draft-team-bar" className="flex justify-center px-6 pt-2 select-none">
      <AvatarSlotsProvider value={avatarSlots}>
        <button
          type="button"
          onClick={() => setRightPanelOpen(!rightPanelOpen)}
          title={`包含 ${memberHandles.join('、')} · 点击查看工作区成员`}
          className="inline-flex items-center gap-2.5 rounded-full px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          <AvatarStack handles={[LEAD_HANDLE, ...shownMembers]} size={22} overlap={4} />
          <span>
            上次在 {folderName} 的编队
            {overflow > 0 ? ` (+${overflow})` : ''}
            {' · '}自动沿用
          </span>
        </button>
      </AvatarSlotsProvider>
    </div>
  );
}
