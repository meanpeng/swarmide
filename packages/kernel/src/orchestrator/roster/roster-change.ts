import type { RosterChangeSeatFingerprint } from '../../util/roster-gate';
import type {
  AbsPath, BackendKind, Effort, ModelRef, PermissionProfile, RosterChangePatchSpec,
  RosterChangePlanItem, RosterChangeSeatSnapshot, Seat, SeatCharter, SeatId, Task,
} from '@swarmide/shared';
import type { Store, WorkspaceMember } from '../../db/store';
import { KernelError } from '../../errors';
import { sha256 } from '../../util/ids';
import { ALL_BACKENDS } from '../context';

export interface ParsedRosterChangeEntry {
  seatRef: string;
  patch?: RosterChangePatchSpec;
  dismiss?: { discardUnmergedWork: boolean; mergeIntoRef?: string };
}

export interface ParsedReviseRosterArgs {
  rationale: string;
  changes: ParsedRosterChangeEntry[];
}

export function clampRosterPermission(permission: PermissionProfile, access: Seat['access']): PermissionProfile {
  if (access === 'read') return 'read_only';
  return permission === 'full_access' ? 'auto_edit' : permission;
}

export function charterHash(charter: SeatCharter): string {
  return sha256(JSON.stringify({
    responsibility: charter.responsibility,
    deliverables: charter.deliverables,
    ownedPaths: charter.ownedPaths,
    forbidden: charter.forbidden,
    autoApproveCommands: charter.autoApproveCommands,
  })).slice(0, 24);
}

const sameStringList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

export function charterPromptChanged(before: SeatCharter, after: SeatCharter): boolean {
  return before.responsibility !== after.responsibility
    || !sameStringList(before.deliverables, after.deliverables)
    || !sameStringList(before.ownedPaths, after.ownedPaths)
    || !sameStringList(before.forbidden, after.forbidden);
}

export function modelsEqual(a: ModelRef, b: ModelRef): boolean {
  return a.backend === b.backend && a.modelId === b.modelId && (a.effort ?? null) === (b.effort ?? null);
}

export function snapshotSeatForPlan(seat: Seat, handleById: ReadonlyMap<SeatId, string>): RosterChangeSeatSnapshot {
  return {
    ephemeral: Boolean(seat.ephemeral),
    permission: seat.permission,
    model: { backend: seat.model.backend, modelId: seat.model.modelId, effort: seat.model.effort ?? null },
    responsibility: seat.charter.responsibility,
    ownedPaths: [...seat.charter.ownedPaths],
    forbidden: [...seat.charter.forbidden],
    checks: seat.checks.map((id) => handleById.get(id)).filter((h): h is string => Boolean(h)),
  };
}

export function computeSeatFingerprint(store: Store, seat: Seat): RosterChangeSeatFingerprint {
  const member = store.tasks.workspaceMember(seat.memberId);
  return {
    seatId: seat.id,
    handle: seat.handle,
    lifecycle: seat.lifecycle,
    ephemeral: Boolean(seat.ephemeral),
    access: seat.access,
    permission: seat.permission,
    model: { backend: seat.model.backend, modelId: seat.model.modelId, effort: seat.model.effort ?? null },
    charterHash: charterHash(seat.charter),
    rosterUpdatedAt: member ? member.updatedAt : null,
    memberId: seat.memberId ?? null,
    checks: [...seat.checks].sort(),
  };
}

const VALID_REVISE_PERMISSIONS = new Set<PermissionProfile>(['read_only', 'ask', 'auto_edit']);
const VALID_EFFORTS = new Set<Effort>(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const strArr = (v: unknown, label: string): string[] => {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new KernelError('bad_request', `${label} 必须是字符串数组`);
  return v.map((x) => x.trim()).filter(Boolean);
};

export function parseReviseRosterArgs(args: Record<string, unknown>): ParsedReviseRosterArgs {
  const rationale = typeof args.rationale === 'string' ? args.rationale.trim() : '';
  if (!rationale) throw new KernelError('bad_request', '请填写本次成员变更原因（rationale）');
  if (!Array.isArray(args.changes) || args.changes.length === 0) throw new KernelError('bad_request', 'changes 至少需要包含 1 项变更');
  if (args.changes.length > 12) throw new KernelError('bad_request', '单次 revise_roster 最多包含 12 项变更');

  const changes: ParsedRosterChangeEntry[] = [];
  for (let i = 0; i < args.changes.length; i++) {
    const raw = args.changes[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new KernelError('bad_request', `changes[${i}] 必须是对象`);
    const item = raw as Record<string, unknown>;
    const seatRef = typeof item.seat === 'string' ? item.seat.trim() : '';
    if (!seatRef) throw new KernelError('bad_request', `changes[${i}].seat 不能为空`);

    const hasPatch = item.patch !== undefined;
    const hasDismiss = item.dismiss !== undefined;
    if (hasPatch === hasDismiss) throw new KernelError('bad_request', `changes[${i}] 必须且只能指定 patch 或 dismiss 之一`);

    if (hasPatch) {
      if (!item.patch || typeof item.patch !== 'object' || Array.isArray(item.patch)) throw new KernelError('bad_request', `changes[${i}].patch 必须是对象`);
      const p = item.patch as Record<string, unknown>;
      if ('access' in p && p.access !== undefined) {
        throw new KernelError('bad_request', '首版不支持对已在岗成员原位切换读写权限（access），请通过招聘新成员处理');
      }
      const patch: RosterChangePatchSpec = {};
      if (p.charter !== undefined) {
        if (!p.charter || typeof p.charter !== 'object' || Array.isArray(p.charter)) throw new KernelError('bad_request', `changes[${i}].patch.charter 必须是对象`);
        const c = p.charter as Record<string, unknown>;
        const cp: Partial<SeatCharter> = {};
        if (c.responsibility !== undefined) {
          if (typeof c.responsibility !== 'string' || !c.responsibility.trim()) throw new KernelError('bad_request', `changes[${i}].patch.charter.responsibility 不能为空`);
          cp.responsibility = c.responsibility.trim();
        }
        if (c.deliverables !== undefined) cp.deliverables = strArr(c.deliverables, `changes[${i}].patch.charter.deliverables`);
        if (c.ownedPaths !== undefined) cp.ownedPaths = strArr(c.ownedPaths, `changes[${i}].patch.charter.ownedPaths`);
        if (c.forbidden !== undefined) cp.forbidden = strArr(c.forbidden, `changes[${i}].patch.charter.forbidden`);
        if (c.autoApproveCommands !== undefined) cp.autoApproveCommands = strArr(c.autoApproveCommands, `changes[${i}].patch.charter.autoApproveCommands`);
        if (Object.keys(cp).length === 0) throw new KernelError('bad_request', `changes[${i}].patch.charter 至少需要包含一个有效字段`);
        patch.charter = cp;
      }
      if (p.permission !== undefined) {
        if (p.permission === 'full_access') throw new KernelError('bad_request', '禁止通过 revise_roster 将成员权限设为 full_access');
        if (typeof p.permission !== 'string' || !VALID_REVISE_PERMISSIONS.has(p.permission as PermissionProfile)) {
          throw new KernelError('bad_request', `无效的权限档位：${String(p.permission)}`);
        }
        patch.permission = p.permission as PermissionProfile;
      }
      if (p.checks !== undefined) patch.checks = strArr(p.checks, `changes[${i}].patch.checks`);
      if (p.model !== undefined) {
        if (!p.model || typeof p.model !== 'object' || Array.isArray(p.model)) throw new KernelError('bad_request', `changes[${i}].patch.model 必须是对象`);
        const m = p.model as Record<string, unknown>;
        const backend = String(m.backend ?? '') as BackendKind;
        const modelId = typeof m.modelId === 'string' ? m.modelId.trim() : '';
        if (!ALL_BACKENDS.includes(backend) || !modelId) throw new KernelError('bad_request', `changes[${i}].patch.model 必须包含有效的 backend 和 modelId`);
        const rawEffort = m.effort;
        let effort: Effort | null = null;
        if (rawEffort !== undefined && rawEffort !== null) {
          if (typeof rawEffort !== 'string' || !VALID_EFFORTS.has(rawEffort as Effort)) {
            throw new KernelError('bad_request', `无效的推理档位 effort：${String(rawEffort)}`);
          }
          effort = rawEffort as Effort;
        }
        patch.model = { backend, modelId, effort };
      }
      if (p.ephemeral !== undefined) {
        if (p.ephemeral !== false) throw new KernelError('bad_request', '不支持将常驻成员降级为临时成员（仅支持 ephemeral: false 转正入册）');
        patch.ephemeral = false;
      }
      if (Object.keys(patch).length === 0) throw new KernelError('bad_request', `changes[${i}].patch 至少需要修改一项属性`);
      changes.push({ seatRef, patch });
    } else {
      if (!item.dismiss || typeof item.dismiss !== 'object' || Array.isArray(item.dismiss)) throw new KernelError('bad_request', `changes[${i}].dismiss 必须是对象`);
      const d = item.dismiss as Record<string, unknown>;
      const mergeIntoRef = typeof d.mergeInto === 'string' && d.mergeInto.trim() ? d.mergeInto.trim() : undefined;
      changes.push({ seatRef, dismiss: { discardUnmergedWork: d.discardUnmergedWork === true, ...(mergeIntoRef ? { mergeIntoRef } : {}) } });
    }
  }
  return { rationale, changes };
}

export function applyCharterPatch(base: SeatCharter, patch?: Partial<SeatCharter>): SeatCharter {
  if (!patch) return base;
  return {
    responsibility: patch.responsibility !== undefined ? patch.responsibility : base.responsibility,
    deliverables: patch.deliverables !== undefined ? [...patch.deliverables] : [...base.deliverables],
    ownedPaths: patch.ownedPaths !== undefined ? [...patch.ownedPaths] : [...base.ownedPaths],
    forbidden: patch.forbidden !== undefined ? [...patch.forbidden] : [...base.forbidden],
    autoApproveCommands: patch.autoApproveCommands !== undefined ? [...patch.autoApproveCommands] : [...base.autoApproveCommands],
  };
}

function formatModelWithEffort(model: ModelRef): string {
  return `${model.backend}/${model.modelId}（${model.effort ?? '默认'}）`;
}

function appendWorkspaceAwareChange<T>(
  lines: string[],
  opts: {
    label: string;
    seatBefore: T;
    seatAfter: T;
    wmBefore?: T;
    wmAfter?: T;
    equal: (a: T, b: T) => boolean;
    format: (v: T) => string;
  },
): void {
  const seatChanged = !opts.equal(opts.seatBefore, opts.seatAfter);
  if (seatChanged) {
    lines.push(`${opts.label}：${opts.format(opts.seatBefore)} → ${opts.format(opts.seatAfter)}`);
  }
  if (opts.wmBefore !== undefined && opts.wmAfter !== undefined) {
    const wmChanged = !opts.equal(opts.wmBefore, opts.wmAfter);
    if (wmChanged && (!seatChanged || !opts.equal(opts.wmBefore, opts.seatBefore))) {
      lines.push(`工作区默认${opts.label}：${opts.format(opts.wmBefore)} → ${opts.format(opts.wmAfter)}`);
    }
  }
}

export function describePatchChanges(
  seat: Seat,
  patch: RosterChangePatchSpec,
  before: RosterChangeSeatSnapshot,
  after: RosterChangeSeatSnapshot,
  workspaceBefore?: WorkspaceMember | null,
): string[] {
  const lines: string[] = [];
  if (patch.ephemeral === false && seat.ephemeral) lines.push('临时成员转正入工作区花名册');
  if (patch.charter?.responsibility !== undefined) {
    appendWorkspaceAwareChange(lines, {
      label: '职责',
      seatBefore: before.responsibility,
      seatAfter: after.responsibility,
      wmBefore: workspaceBefore?.charter.responsibility,
      wmAfter: workspaceBefore ? after.responsibility : undefined,
      equal: (a, b) => a === b,
      format: (v) => v || '（空）',
    });
  }
  if (patch.charter?.ownedPaths !== undefined) {
    lines.push(`负责目录：${after.ownedPaths.length ? after.ownedPaths.join('、') : '（无）'}`);
  }
  if (patch.charter?.forbidden !== undefined) {
    lines.push(`禁止修改：${after.forbidden.length ? after.forbidden.join('、') : '（无）'}`);
  }
  if (patch.charter?.deliverables !== undefined) lines.push('更新交付物约定');
  if (patch.charter?.autoApproveCommands !== undefined) lines.push('更新自动放行命令白名单');
  if (patch.permission !== undefined) {
    appendWorkspaceAwareChange(lines, {
      label: '权限',
      seatBefore: before.permission,
      seatAfter: after.permission,
      wmBefore: workspaceBefore?.permission,
      wmAfter: workspaceBefore ? clampRosterPermission(patch.permission, workspaceBefore.access) : undefined,
      equal: (a, b) => a === b,
      format: (v) => v,
    });
  }
  if (patch.model !== undefined) {
    appendWorkspaceAwareChange(lines, {
      label: '模型',
      seatBefore: before.model,
      seatAfter: after.model,
      wmBefore: workspaceBefore?.model,
      wmAfter: workspaceBefore ? after.model : undefined,
      equal: modelsEqual,
      format: formatModelWithEffort,
    });
  }
  if (patch.checks !== undefined) {
    lines.push(`默认审查对象：${after.checks.length ? after.checks.join('、') : '（无）'}`);
  }
  return lines.length ? lines : ['配置无实质变更'];
}

export function verifyRosterChangeFingerprints(
  store: Store,
  task: Task,
  fingerprints: readonly RosterChangeSeatFingerprint[],
  items: readonly RosterChangePlanItem[],
  isHandleClaimed: (projectDir: AbsPath, handle: string) => boolean,
  recomputeAffected?: (item: RosterChangePlanItem) => Array<{ taskId: Task['id']; idleCopy: boolean; seatId?: SeatId }>,
): string | null {
  const rosterByHandle = new Map<string, WorkspaceMember>(
    task.projectDir ? store.tasks.workspaceMembers(task.projectDir).map((m) => [m.handle, m]) : [],
  );
  for (const fp of fingerprints) {
    const cur = store.tasks.getSeat(task.id, fp.seatId);
    if (!cur) return `成员 @${fp.handle} 已不存在`;
    if (cur.lifecycle !== fp.lifecycle || cur.lifecycle !== 'active') return `成员 @${fp.handle} 当前不在岗（${cur.lifecycle}）`;
    if (cur.handle !== fp.handle) return `成员 @${fp.handle} 已更名为 @${cur.handle}`;
    if (Boolean(cur.ephemeral) !== fp.ephemeral) return `成员 @${fp.handle} 的临时/常驻归属已变化`;
    if (cur.access !== fp.access) return `成员 @${fp.handle} 的读写权限已变化`;
    if (cur.permission !== fp.permission) return `成员 @${fp.handle} 的权限档位已变化（${fp.permission} → ${cur.permission}）`;
    if (!modelsEqual(cur.model, fp.model)) return `成员 @${fp.handle} 的模型已变化`;
    if (charterHash(cur.charter) !== fp.charterHash) return `成员 @${fp.handle} 的职责章程已变化`;
    if ((cur.memberId ?? null) !== fp.memberId) return `成员 @${fp.handle} 的工作区身份已变化`;
    if (fp.checks && JSON.stringify([...cur.checks].sort()) !== JSON.stringify(fp.checks)) return `成员 @${fp.handle} 的审查关系已变化`;
    const member = store.tasks.workspaceMember(cur.memberId);
    if ((member?.updatedAt ?? null) !== fp.rosterUpdatedAt) return `工作区花名册中 @${fp.handle} 已被其他操作修改`;
  }
  if (task.projectDir) {
    for (const item of items) {
      if (item.kind === 'patch' && item.patch?.ephemeral === false) {
        if (rosterByHandle.has(item.handle)) return `工作区花名册已存在同名成员 @${item.handle}，无法转正`;
        if (isHandleClaimed(task.projectDir, item.handle)) return `工作区正在审批同名成员 @${item.handle}，无法转正`;
        if (store.tasks.workspaceHandleInUse(task.projectDir, item.handle, item.seatId)) {
          return `工作区其他会话已存在同名常驻成员 @${item.handle}，无法转正`;
        }
      }
      if (item.scope === 'workspace' && recomputeAffected) {
        const keyOf = (list: ReadonlyArray<{ taskId: string; idleCopy: boolean; seatId?: string }>) =>
          list.map((t) => `${t.taskId}:${t.seatId ?? ''}:${item.kind === 'patch' ? String(t.idleCopy) : ''}`).sort().join('|');
        const expected = keyOf(item.affectedTasks);
        const actual = keyOf(recomputeAffected(item));
        if (expected !== actual) {
          return `成员 @${item.handle} 受影响的跨任务副本集合或状态已变化（可能有新任务继承该成员或副本已投入工作），请重新提议`;
        }
      }
    }
  }
  return null;
}
