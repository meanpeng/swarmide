import type { BoardEvent, BoardSeq, CommandParams, CommandResult, Seat, Task, TaskId } from '@swarmide/shared';

const KIND_LABEL: Record<BoardEvent['kind'], string> = {
  user_message: '用户',
  agent_message: '成员',
  handoff: '交接',
  review_request: '提审',
  review_verdict: '审查结论',
  gate: '决策',
  system: '系统',
};

const fmtTime = (ms: number): string => {
  const d = new Date(ms),
    p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

const fence = (body: string): string => '`'.repeat(Math.max(2, ...(body.match(/`+/g) ?? []).map((m) => m.length)) + 1);

const actorName = (ev: BoardEvent, seatsById: Map<string, Seat>): string =>
  ev.from.kind === 'user'
    ? '用户'
    : ev.from.kind === 'kernel'
      ? '系统'
      : (ev.fromSnapshot?.handle ?? seatsById.get(ev.from.seatId)?.handle ?? '成员');

export function taskExportFilename(task: Pick<Task, 'title' | 'id'>): string {
  const safe =
    task.title
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60) || String(task.id);
  return `${safe}.md`;
}

export function taskToMarkdown(task: Task, seats: Seat[], events: BoardEvent[]): string {
  const seatsById = new Map(seats.map((s) => [String(s.id), s]));
  const lines = [
    `# ${task.title}`,
    '',
    `- 状态：${task.status}`,
    ...(task.projectDir ? [`- 项目目录：\`${task.projectDir}\``] : []),
    `- 创建时间：${fmtTime(task.createdAt)}`,
    `- 更新时间：${fmtTime(task.updatedAt)}`,
    '',
  ];

  const members = seats.filter((s) => s.lifecycle !== 'dismissed' && s.lifecycle !== 'proposed');
  if (members.length) {
    lines.push('## 成员', '');
    for (const s of members) {
      const resp = s.charter.responsibility.replace(/\s+/g, ' ').trim();
      lines.push(
        `- @${s.handle}（${s.role === 'lead' ? '主控' : '成员'}，${s.model.backend}/${s.model.modelId}）${resp ? `：${resp}` : ''}`,
      );
    }
    lines.push('');
  }

  lines.push('## 对话与看板记录', '');
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  if (!sorted.length) lines.push('_（暂无记录）_', '');
  for (const ev of sorted) {
    const body = ev.body.trim();
    if (!body) continue;
    const tag = ev.kind === 'user_message' || ev.kind === 'agent_message' ? '' : ` · ${KIND_LABEL[ev.kind]}`;
    const f = fence(body);
    lines.push(`### #${ev.seq} ${actorName(ev, seatsById)}${tag} · ${fmtTime(ev.createdAt)}`, '', `${f}markdown`, body, f, '');
  }
  return (
    lines
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trimEnd() + '\n'
  );
}

const BOARD_PAGE_LIMIT = 200;

/** Typed `board/page` RPC, normally `useSwarmControllers().history.boardPage`. */
export type BoardPageFn = (params: CommandParams<'board/page'>) => Promise<CommandResult<'board/page'>>;

export async function fetchAllBoardEvents(boardPage: BoardPageFn, taskId: TaskId | string): Promise<BoardEvent[]> {
  const bySeq = new Map<number, BoardEvent>();
  let before: BoardSeq | undefined;
  for (let i = 0; i < 5000; i++) {
    const page = await boardPage({ taskId: taskId as TaskId, beforeSeq: before, limit: BOARD_PAGE_LIMIT });
    if (!page.length) break;
    for (const e of page) bySeq.set(e.seq, e);
    const min = Math.min(...page.map((e) => e.seq)) as BoardSeq;
    if ((before !== undefined && min >= before) || min <= 1) break;
    before = min;
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}
