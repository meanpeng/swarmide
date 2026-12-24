import type {
  BackendKind,
  HiringModelSettings,
  PermissionProfile,
  PermissionSettings,
  PermissionSettingsPatch,
  RecoverySettings,
  Seat,
  SeatId,
  SubscriptionTierSettings,
  TaskId,
} from '@swarmide/shared';
import { ALL_BACKENDS, emitSeat, requireSeat, type OrchestratorContext } from '../context';
import { testTypeSafeConnection } from '../decision-reviewer';
import { supportsNativeSandbox } from './engine-catalog';
import {
  readStoredHiringModelSettings,
  readStoredSubscriptionTiers,
  writeStoredHiringModelSettings,
  writeStoredSubscriptionTiers,
} from './hiring-models';
import {
  clampAiThreshold,
  PERMISSION_SETTINGS_KEY,
  readStoredPermissionSettings,
  resolveAiAutoApproval,
  toPublicAiAutoApproval,
} from '../permission-settings';
import { KernelError } from '../../errors';
import { readStoredRecoverySettings, writeStoredRecoverySettings } from './host-resume';
import type { SessionLifecycle } from './session-lifecycle';
import type { TurnStream } from '../turns/turn-stream';

export class SessionSettings {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly sessions: SessionLifecycle,
    private readonly turns: TurnStream,
  ) {}

  getPermissionSettings(): PermissionSettings {
    const stored = readStoredPermissionSettings(this.ctx.store);
    const sandboxAvailable: Partial<Record<BackendKind, boolean>> = {};
    for (const b of ALL_BACKENDS) sandboxAvailable[b] = supportsNativeSandbox(this.ctx.adapters[b]);
    return {
      sandboxFallback: stored.sandboxFallback,
      projectScripts: stored.projectScripts,
      sandboxAvailable,
      aiAutoApproval: toPublicAiAutoApproval(resolveAiAutoApproval(stored.aiAutoApproval)),
    };
  }

  async setPermissionSettings(patch: PermissionSettingsPatch): Promise<PermissionSettings> {
    const before = readStoredPermissionSettings(this.ctx.store);
    const ai = patch.aiAutoApproval;
    const apiKey = ai && 'apiKey' in ai ? (typeof ai.apiKey === 'string' ? ai.apiKey.trim() || null : null) : before.aiAutoApproval.apiKey;
    const next = {
      sandboxFallback: { ...before.sandboxFallback, ...(patch.sandboxFallback ?? {}) },
      projectScripts: typeof patch.projectScripts === 'boolean' ? patch.projectScripts : before.projectScripts,
      aiAutoApproval: {
        enabled: typeof ai?.enabled === 'boolean' ? ai.enabled : before.aiAutoApproval.enabled,
        threshold: clampAiThreshold(ai?.threshold, before.aiAutoApproval.threshold),
        apiKey,
      },
    };
    this.ctx.store.setMeta(PERMISSION_SETTINGS_KEY, JSON.stringify(next));
    const changed = (Object.keys(next.sandboxFallback) as BackendKind[]).filter(
      (b) => next.sandboxFallback[b] !== before.sandboxFallback[b],
    );
    if (changed.length) {
      for (const [sid, ref] of this.sessions.liveSessionSeats()) {
        const seat = this.ctx.store.tasks.getSeat(ref.taskId, ref.seatId);
        if (
          !seat ||
          seat.role !== 'lead' ||
          seat.currentSessionId !== sid ||
          !this.sessions.hasHandle(sid) ||
          seat.permission !== 'auto_edit' ||
          !changed.includes(seat.model.backend) ||
          this.turns.has(seat.id)
        )
          continue;
        await this.sessions.closeSession(sid);
        this.ctx.store.tasks.updateSeat(seat.taskId, seat.id, { currentSessionId: null });
        emitSeat(this.ctx, seat.taskId, seat.id);
      }
      this.ctx.emit('kernel/notice', {
        level: 'info',
        message: '主控沙箱设置已更新：主控空闲时下一回合重开会话后生效，正在工作时在会话重开后生效。成员始终在沙箱内运行。',
        taskId: null,
      });
    }
    return this.getPermissionSettings();
  }

  testAiAutoApproval(candidateKey?: string) {
    const { apiKey } = resolveAiAutoApproval(readStoredPermissionSettings(this.ctx.store).aiAutoApproval);
    return testTypeSafeConnection((typeof candidateKey === 'string' ? candidateKey.trim() : '') || apiKey || '');
  }

  getHiringModelSettings(): HiringModelSettings {
    return readStoredHiringModelSettings(this.ctx.store);
  }

  setHiringModelSettings(settings: HiringModelSettings): HiringModelSettings {
    return writeStoredHiringModelSettings(this.ctx.store, settings);
  }

  getSubscriptionTiers(): SubscriptionTierSettings {
    return readStoredSubscriptionTiers(this.ctx.store);
  }

  setSubscriptionTiers(settings: SubscriptionTierSettings): SubscriptionTierSettings {
    return writeStoredSubscriptionTiers(this.ctx.store, settings);
  }

  getRecoverySettings(): RecoverySettings {
    return readStoredRecoverySettings(this.ctx.store);
  }

  setRecoverySettings(patch: Partial<RecoverySettings>): RecoverySettings {
    return writeStoredRecoverySettings(this.ctx.store, patch);
  }

  async setSeatPermission(taskId: TaskId, seatId: SeatId, permission: PermissionProfile, confirmFullAccess?: boolean): Promise<Seat> {
    const { store } = this.ctx;
    const seat = requireSeat(store, taskId, seatId, `seat ${seatId} not found in task ${taskId}`);
    if (seat.role === 'member' && permission !== 'auto_edit' && permission !== 'read_only') {
      throw new KernelError('bad_request', '成员只能是 auto_edit（在沙箱内自动编辑）或 read_only；被拦下的命令由成员申请、主控决定');
    }
    if (permission === 'full_access' && !confirmFullAccess)
      throw new KernelError('bad_request', '切换到跳过确认（full_access）档位需要用户二次确认（confirmFullAccess: true）');
    const changed = seat.permission !== permission;
    store.tasks.updateSeat(taskId, seatId, { permission });
    if (changed && seat.currentSessionId && !this.sessions.sessionPermissionsMatch({ ...seat, permission }, seat.currentSessionId)) {
      await this.sessions.dropSeatSession(seat);
    }
    const updated = store.tasks.getSeat(taskId, seatId)!;
    this.ctx.emit('seat/updated', { seat: updated });
    if (changed) this.ctx.drainQueue();
    return updated;
  }
}
