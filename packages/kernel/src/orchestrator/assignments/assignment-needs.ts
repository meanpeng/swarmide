import type { AssignmentNeeds, Seat, SeatId, SessionGrants, TaskId } from '@swarmide/shared';
import type { Store } from '../../db/store';
import { KernelError } from '../../errors';
import { effectiveSeatPermission, type OrchestratorContext } from '../context';

/**
 * Assignment-scoped capability grants (docs/CAPABILITY_GRANTS.md): the lead declares what the work needs, the kernel
 * checks the author can be granted it before dispatch, and the author's sandbox carries it while the assignment is open.
 */

const MAX_HOSTS = 10;
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
const CLOSED: ReadonlySet<string> = new Set(['accepted', 'cancelled']);

/** Validates `assign.needs`; returns undefined when nothing is needed. */
export function parseAssignmentNeeds(raw: unknown): AssignmentNeeds | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new KernelError('bad_request', 'needs 应为对象：{ hosts?: string[], localServer?: boolean }');
  const r = raw as { hosts?: unknown; localServer?: unknown };
  const hosts = [...new Set((Array.isArray(r.hosts) ? r.hosts : []).map((h) => String(h).trim().toLowerCase()))].filter(Boolean);
  const bad = hosts.filter((h) => !HOST_RE.test(h));
  if (bad.length)
    throw new KernelError('bad_request', `needs.hosts 只接受完整域名（不含协议、端口、路径、通配符或 IP）：${bad.join('、')}`);
  if (hosts.length > MAX_HOSTS) throw new KernelError('bad_request', `needs.hosts 最多 ${MAX_HOSTS} 个域名`);
  const localServer = r.localServer === true;
  return hosts.length || localServer ? { ...(hosts.length ? { hosts } : {}), ...(localServer ? { localServer } : {}) } : undefined;
}

/** Refuses the dispatch when the author cannot be granted the needs, naming what to do instead. */
export function assertNeedsGrantable(ctx: OrchestratorContext, seat: Seat, needs: AssignmentNeeds): void {
  if (seat.role !== 'member' || seat.access !== 'write' || effectiveSeatPermission(seat) !== 'auto_edit') {
    throw new KernelError('bad_request', `@${seat.handle} 不是可写成员，没有可授予能力的命令沙箱；需要联网或本机服务的工作请派给可写成员`);
  }
  const gaps = ctx.adapters[seat.model.backend]?.grantGaps?.(needs) ?? ['该后端不支持派工级能力授予'];
  if (gaps.length)
    throw new KernelError(
      'bad_request',
      `无法为 @${seat.handle} 授予所需能力：${gaps.join('；')}。请改派给能满足的成员（如 Claude 或 Codex 可写成员），或调整方案`,
    );
}

/** Union of the needs of the seat's open assignments; undefined when nothing is granted. */
export function seatGrants(store: Store, taskId: TaskId, seatId: SeatId): SessionGrants | undefined {
  const open = new Set(
    store.workflow
      .assignmentsOf(taskId, seatId)
      .filter((a) => !CLOSED.has(a.state))
      .map((a) => a.id as string),
  );
  if (!open.size) return undefined;
  const hosts = new Set<string>();
  let localServer = false;
  for (const e of store.execution.kernelEventsOfType(taskId, 'assign')) {
    if (!open.has(String(e.payload.assignmentId))) continue;
    const needs = e.payload.needs as AssignmentNeeds | undefined;
    for (const h of needs?.hosts ?? []) hosts.add(h);
    if (needs?.localServer) localServer = true;
  }
  return hosts.size || localServer ? { hosts: [...hosts].sort(), localServer } : undefined;
}

export function describeNeeds(needs: AssignmentNeeds): string {
  return [needs.hosts?.length ? `联网 ${needs.hosts.join('、')}` : null, needs.localServer ? '本机起服务' : null]
    .filter(Boolean)
    .join('；');
}
