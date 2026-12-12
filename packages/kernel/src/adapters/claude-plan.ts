import type { PlanEntry, PlanStatus } from '@swarmide/shared';
import { parsePlanEntries } from './types';

type PendingPlanOp =
  | { kind: 'create'; content: string }
  | { kind: 'update'; taskId: string; status?: PlanStatus | 'deleted'; content?: string };

const parseUpdateStatus = (raw: unknown): PlanStatus | 'deleted' | undefined =>
  raw === 'pending' || raw === 'in_progress' || raw === 'completed' || raw === 'deleted' ? raw : undefined;

function extractIdFromObject(obj: Record<string, unknown>): string | null {
  const nested = obj.task && typeof obj.task === 'object' ? (obj.task as Record<string, unknown>).id : undefined;
  const raw = obj.taskId ?? obj.id ?? nested;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  return typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : null;
}

function rawContentText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    const joined = raw
      .map((x) => (typeof x === 'string' ? x : typeof x?.text === 'string' ? x.text : ''))
      .filter(Boolean)
      .join('\n');
    if (joined) return joined;
  }
  return raw == null ? '' : JSON.stringify(raw);
}

export class ClaudePlanReducer {
  private readonly tasks = new Map<string, PlanEntry>();
  private readonly pending = new Map<string, PendingPlanOp>();
  private seq = 0;

  reset(): void {
    this.tasks.clear();
    this.pending.clear();
    this.seq = 0;
  }
  clearPending(): void {
    this.pending.clear();
  }

  onToolUse(toolUseId: string, name: string, rawInput: unknown): PlanEntry[] | null {
    const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : null;
    if (name === 'TodoWrite') {
      if (!input || !Array.isArray(input.todos)) return null;
      this.tasks.clear();
      this.pending.clear();
      return parsePlanEntries(input.todos);
    }
    if (name === 'TaskCreate') {
      if (toolUseId) this.pending.set(toolUseId, { kind: 'create', content: String(input?.subject ?? input?.content ?? '') });
      return null;
    }
    if (name === 'TaskUpdate') {
      const taskId = String(input?.taskId ?? input?.id ?? '').trim();
      if (!toolUseId || !taskId) return null;
      const hasSubject = typeof input?.subject === 'string' || typeof input?.content === 'string';
      this.pending.set(toolUseId, {
        kind: 'update',
        taskId,
        status: parseUpdateStatus(input?.status),
        ...(hasSubject ? { content: String(input?.subject ?? input?.content) } : {}),
      });
    }
    return null;
  }

  onToolResult(toolUseId: string, rawContent: unknown, isError: boolean): PlanEntry[] | null {
    const op = this.pending.get(toolUseId);
    if (!op) return null;
    this.pending.delete(toolUseId);
    if (isError) return null;
    if (op.kind === 'create') {
      this.tasks.set(this.extractTaskId(rawContent), { content: op.content, status: 'pending' });
      return [...this.tasks.values()];
    }
    const targetId = this.tasks.has(op.taskId) ? op.taskId : op.taskId.replace(/^#/, '');
    const existing = this.tasks.get(targetId);
    if (!existing) return null;
    if (op.status === 'deleted') this.tasks.delete(targetId);
    else this.tasks.set(targetId, { content: op.content ?? existing.content, status: op.status ?? existing.status });
    return [...this.tasks.values()];
  }

  private extractTaskId(rawContent: unknown): string {
    if (rawContent && typeof rawContent === 'object' && !Array.isArray(rawContent)) {
      const direct = extractIdFromObject(rawContent as Record<string, unknown>);
      if (direct) return direct;
    }
    const text = rawContentText(rawContent).trim();
    if (text.startsWith('{')) {
      try {
        const parsed = JSON.parse(text);
        const fromJson = parsed && typeof parsed === 'object' ? extractIdFromObject(parsed as Record<string, unknown>) : null;
        if (fromJson) return fromJson;
      } catch {
        /* fall through */
      }
    }
    const matched = /#(\d+)/.exec(text)?.[1] ?? /^\s*(\d+)\s*$/.exec(text)?.[1] ?? /Task\s+#([^\s:.,;]+)/i.exec(text)?.[1];
    if (matched) return matched;
    do {
      this.seq += 1;
    } while (this.tasks.has(String(this.seq)));
    return String(this.seq);
  }
}
