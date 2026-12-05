import type { BoardEvent, BoardSeq, KernelClient, Seat, Task, TaskId } from '@swarmide/shared';

const KIND_LABEL: Record<BoardEvent['kind'], string> = {
  user_message: '用户', agent_message: '成员', handoff: '交接', review_request: '提审',
  review_verdict: '审查结论', approval: '审批', gate: '决策', system: '系统',
};

function fmtTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 围栏长度需大于正文中最长的反引号串，避免正文里的 ``` 提前闭合。 */
function fence(body: string): string {
  const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map((m) => m.length));
  return '`'.repeat(longest + 1);
}

function actorName(ev: BoardEvent, seatsById: Map<string, Seat>): string {
  if (ev.from.kind === 'user') return '用户';
  if (ev.from.kind === 'kernel') return '系统';
  return ev.fromSnapshot?.handle ?? seatsById.get(ev.from.seatId)?.handle ?? '成员';
}

export function taskExportFilename(task: Pick<Task, 'title' | 'id'>): string {
  const safe = task.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || String(task.id);
  return `${safe}.md`;
}

/** 把任务与其看板事件渲染为 Markdown。事件按 seq 升序；不包含凭证、payload 原文等内部字段。 */
export function taskToMarkdown(task: Task, seats: Seat[], events: BoardEvent[]): string {
  const seatsById = new Map(seats.map((s) => [String(s.id), s]));
  const lines: string[] = [`# ${task.title}`, ''];
  lines.push(`- 状态：${task.status}`);
  if (task.projectDir) lines.push(`- 项目目录：\`${task.projectDir}\``);
  lines.push(`- 创建时间：${fmtTime(task.createdAt)}`);
  lines.push(`- 更新时间：${fmtTime(task.updatedAt)}`, '');

  const members = seats.filter((s) => s.lifecycle !== 'dismissed' && s.lifecycle !== 'proposed');
  if (members.length > 0) {
    lines.push('## 成员', '');
    for (const s of members) {
      const resp = s.charter.responsibility.replace(/\s+/g, ' ').trim();
      lines.push(`- @${s.handle}（${s.role === 'lead' ? '主控' : '成员'}，${s.model.backend}/${s.model.modelId}）${resp ? `：${resp}` : ''}`);
    }
    lines.push('');
  }

  lines.push('## 对话与看板记录', '');
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  if (sorted.length === 0) lines.push('_（暂无记录）_', '');
  for (const ev of sorted) {
    const body = ev.body.trim();
    if (!body) continue;
    const tag = ev.kind === 'user_message' || ev.kind === 'agent_message' ? '' : ` · ${KIND_LABEL[ev.kind]}`;
    lines.push(`### #${ev.seq} ${actorName(ev, seatsById)}${tag} · ${fmtTime(ev.createdAt)}`, '');
    const f = fence(body);
    lines.push(f + 'markdown', body, f, '');
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

/** 内核单页上限（coordinator.boardPage 会把 limit 截到 200）；请求值不得依赖更大的页。 */
export const BOARD_PAGE_LIMIT = 200;

/**
 * 从最新往旧翻页取完整看板。以「空页 / 没有更小的 seq」判停，而不是「页不满」，
 * 这样即使内核页容量小于请求值也不会丢记录。
 */
export async function fetchAllBoardEvents(client: Pick<KernelClient, 'call'>, taskId: TaskId | string): Promise<BoardEvent[]> {
  const bySeq = new Map<number, BoardEvent>();
  let before: BoardSeq | undefined;
  for (let i = 0; i < 5000; i++) {
    const page = await client.call('board/page', { taskId: taskId as TaskId, beforeSeq: before, limit: BOARD_PAGE_LIMIT });
    if (page.length === 0) break;
    for (const e of page) bySeq.set(e.seq, e);
    const min = Math.min(...page.map((e) => e.seq)) as BoardSeq;
    if (before !== undefined && min >= before) break;
    before = min;
    if (min <= 1) break;
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}
