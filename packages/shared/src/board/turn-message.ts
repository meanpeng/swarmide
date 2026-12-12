import type { TurnMessagePart, TurnStep, TurnWorkCounts } from '../turn';

const PLAN_TOOLS = new Set(['update_steps', 'update_plan', 'todowrite', 'taskcreate', 'taskupdate', 'tasklist', 'taskget']);
const EVENT_BACKED_TOOLS = new Set([
  'assign',
  'handoff',
  'submit_for_review',
  'review_verdict',
  'board_post',
  'propose_staffing',
  'ask_user',
  'dispute',
  'experience_record',
  'arbitrate',
  'request_command',
  'respond_command',
]);

export function isPlanToolName(name: string | null | undefined): boolean {
  const bare = name
    ?.trim()
    .split(/__|[.:/]/)
    .pop();
  return bare !== undefined && PLAN_TOOLS.has(bare.toLowerCase());
}

export function swarmToolKey(name: string): string | undefined {
  const match = /(?:^|__)swarm__([a-z_]+)$/i.exec(name) ?? /^(?:mcp_swarm_|swarm\.)?([a-z_]+)$/i.exec(name);
  return match?.[1]?.toLowerCase();
}

export function isEventBackedSwarmStep(step: { kind: string; name?: string; status?: string }): boolean {
  if (step.kind !== 'tool' || !step.name || step.status !== 'completed') return false;
  const key = swarmToolKey(step.name);
  return key !== undefined && EVENT_BACKED_TOOLS.has(key);
}

export function isTurnWorkStep<T extends TurnStep>(step: T): step is Exclude<T, { kind: 'text' }> {
  return step.kind === 'thought' || (step.kind === 'tool' && !isPlanToolName(step.name) && !isEventBackedSwarmStep(step));
}

export function emptyTurnWorkCounts(): TurnWorkCounts {
  return { read: 0, edit: 0, shell: 0, other: 0, failed: 0, thought: false };
}

export function countTurnWork(steps: readonly TurnStep[]): TurnWorkCounts {
  const counts = emptyTurnWorkCounts();
  for (const step of steps) {
    if (!isTurnWorkStep(step)) continue;
    if (step.kind === 'thought') {
      counts.thought = true;
      continue;
    }
    if (step.status === 'failed' || step.status === 'denied') counts.failed++;
    switch (step.toolKind) {
      case 'read':
      case 'search':
      case 'fetch':
        counts.read++;
        break;
      case 'edit':
      case 'move':
      case 'delete':
        counts.edit++;
        break;
      case 'execute':
        counts.shell++;
        break;
      default:
        counts.other++;
    }
  }
  return counts;
}

/** Preserves interleaving without duplicating prose or sending tool arguments, output or reasoning. */
export function turnMessageParts(steps: readonly TurnStep[]): TurnMessagePart[] {
  const parts: TurnMessagePart[] = [];
  let bodyOffset = 0;
  let workStart: number | undefined;
  const finishWork = (end: number) => {
    if (workStart === undefined) return;
    const workSteps = steps.slice(workStart, end).filter(isTurnWorkStep);
    const first = workSteps[0];
    const last = workSteps.at(-1);
    parts.push({
      kind: 'work',
      from: workStart,
      to: end,
      counts: countTurnWork(workSteps),
      startedAt: first?.startedAt,
      endedAt: last?.endedAt ?? last?.startedAt,
    });
    workStart = undefined;
  };
  steps.forEach((step, index) => {
    if (step.kind === 'text') {
      finishWork(index);
      const end = bodyOffset + step.text.length;
      if (end > bodyOffset) parts.push({ kind: 'text', from: bodyOffset, to: end });
      bodyOffset = end + 2; // TurnStream joins prose with two newlines.
    } else if (isTurnWorkStep(step)) {
      workStart ??= index;
    }
  });
  finishWork(steps.length);
  return parts;
}
