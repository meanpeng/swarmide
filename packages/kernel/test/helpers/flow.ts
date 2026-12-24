/** Controllable fake adapter + in-memory orchestrator environment shared by conversation-flow and review tests. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type {
  ApprovalDecision,
  BackendKind,
  BackendModelList,
  BoardRecord,
  EngineCapabilities,
  EngineSessionId,
  EventName,
  NormEvent,
  QuotaSnapshot,
  SessionHandle,
  SessionOpenOptions,
  StopReason,
  TaskId,
  TokenTotals,
  TurnId,
  UserTurnInput,
} from '@swarmide/shared';
import type { KernelEvents } from '../../src/util/kernel-events';
import { grantGapsFor, type AdapterControl, type KernelAdapter } from '../../src/adapters/types';
import { Store } from '../../src/db/store';
import type { AiCommandReviewer } from '../../src/orchestrator/decision-reviewer';
import type { Confine } from '../../src/orchestrator/environment-runner';
import type { CommandRunner } from '../../src/orchestrator/command-runner';
import { Coordinator as Orchestrator } from '../../src/orchestrator/coordinator';
import { Emitter } from '../../src/util/emitter';
import { WorktreeManager } from '../../src/worktree/manager';

export class FlowAdapter implements KernelAdapter {
  readonly capabilities: EngineCapabilities;
  private readonly events = new Emitter<NormEvent>();
  private readonly controls = new Emitter<AdapterControl>();
  private nextTurn = 1;
  private nextNative = 1;
  private readonly active = new Map<EngineSessionId, TurnId>();
  readonly sent: { handle: SessionHandle; input: UserTurnInput; turnId: TurnId }[] = [];
  readonly opened: { opts: SessionOpenOptions; handle: SessionHandle }[] = [];
  /** Same grant support as the real backend (docs/CAPABILITY_GRANTS.md §4.2). */
  grantGaps(needs: Parameters<typeof grantGapsFor>[1]): string[] {
    return grantGapsFor(this.backend, needs);
  }
  readonly steered: { handle: SessionHandle; input: UserTurnInput }[] = [];
  readonly interrupts: EngineSessionId[] = [];
  autoFinish = false;
  onSend?: (handle: SessionHandle, input: UserTurnInput) => Promise<void>;
  failSteer = false;
  /** When true, steer() returns a promise the test settles explicitly via `heldSteers`. */
  holdSteers = false;
  readonly heldSteers: { text: string; settled: boolean; resolve: () => void }[] = [];
  clock = 1_000;

  constructor(
    readonly backend: BackendKind,
    steer: EngineCapabilities['steer'],
  ) {
    this.capabilities = {
      backend,
      cliVersion: 'fake',
      protocolVersion: 'fake',
      streaming: true,
      steer,
      interrupt: true,
      interruptKillsTools: true,
      compact: 'native',
      resume: true,
      hostApprovals: true,
      mcpInjection: true,
      contextUsage: 'reported',
      contextWindow: 'reported',
      quota: 'poll',
      liveModelSwitch: true,
      readOnlyEnforcement: 'cli',
      sandbox: 'cli',
      backgroundTasks: backend === 'claude-code' ? 'reported' : 'unknown',
    };
  }
  onEvent(l: (e: NormEvent) => void): () => void {
    return this.events.on(l);
  }
  onControl(l: (c: AdapterControl) => void): () => void {
    return this.controls.on(l);
  }
  emitControl(c: AdapterControl): void {
    this.controls.emit(c);
  }
  emitEvent(e: NormEvent): void {
    this.events.emit(e);
  }
  private base(handle: SessionHandle) {
    this.clock += 10;
    return { sessionId: handle.sessionId, backend: this.backend, turnId: this.active.get(handle.sessionId) ?? null, at: this.clock };
  }
  async probe(): Promise<EngineCapabilities> {
    return this.capabilities;
  }
  /** When set, `open()` waits for it — lets tests hold a turn in its startup window. */
  openHold?: Promise<void>;
  async open(opts: SessionOpenOptions): Promise<SessionHandle> {
    if (this.openHold) await this.openHold;
    const handle: SessionHandle = {
      sessionId: opts.sessionId,
      backend: this.backend,
      nativeId: opts.resumeNativeId ?? `${this.backend}_n${this.nextNative++}`,
      pid: 4000,
    };
    this.opened.push({ opts, handle });
    return handle;
  }
  async send(handle: SessionHandle, input: UserTurnInput): Promise<TurnId> {
    if (this.onSend) await this.onSend(handle, input);
    const turnId = `t${this.nextTurn++}` as TurnId;
    this.active.set(handle.sessionId, turnId);
    this.sent.push({ handle, input, turnId });
    this.events.emit({ ...this.base(handle), type: 'turn_started' });
    if (this.autoFinish) queueMicrotask(() => this.finish(handle));
    return turnId;
  }
  /** The engine starts a turn on its own, as Claude Code does when a background task finishes. */
  selfStart(handle: SessionHandle): void {
    const turnId = `t${this.nextTurn++}` as TurnId;
    this.active.set(handle.sessionId, turnId);
    this.controls.emit({ type: 'self_turn', sessionId: handle.sessionId, turnId });
    this.events.emit({ ...this.base(handle), type: 'turn_started' });
  }
  text(handle: SessionHandle, text: string): void {
    this.events.emit({ ...this.base(handle), type: 'text_delta', messageId: 'm', text });
  }
  tool(handle: SessionHandle, id: string, status: 'in_progress' | 'completed', output?: string): void {
    if (status === 'in_progress') {
      this.events.emit({
        ...this.base(handle),
        type: 'tool_call',
        toolCallId: id,
        name: 'Read',
        kind: 'read',
        title: `Read ${id}`,
        input: { file: id },
        status,
      });
    } else {
      this.events.emit({ ...this.base(handle), type: 'tool_update', toolCallId: id, status, output });
    }
  }
  finish(handle: SessionHandle, stopReason: StopReason = 'end_turn', totals: TokenTotals | null = null): void {
    const b = this.base(handle);
    this.active.delete(handle.sessionId);
    this.events.emit({ ...b, type: 'turn_end', stopReason, totals, durationMs: 5 });
  }
  async steer(handle: SessionHandle, input: UserTurnInput): Promise<void> {
    if (this.capabilities.steer !== 'native' || this.failSteer) throw new Error('steer rejected');
    this.steered.push({ handle, input });
    if (this.holdSteers) {
      await new Promise<void>((resolve) => {
        const entry = {
          text: input.text,
          settled: false,
          resolve: () => {
            entry.settled = true;
            resolve();
          },
        };
        this.heldSteers.push(entry);
      });
    }
  }
  async interrupt(handle: SessionHandle): Promise<void> {
    this.interrupts.push(handle.sessionId);
    // Real adapters acknowledge the interrupt asynchronously (turn_end:interrupted arrives later).
    if (this.active.has(handle.sessionId)) setTimeout(() => this.finish(handle, 'interrupted'), 0);
  }
  readonly approvalAnswers: { id: string; decision: ApprovalDecision }[] = [];
  async respondApproval(_h: SessionHandle, id: string, decision: ApprovalDecision): Promise<void> {
    this.approvalAnswers.push({ id, decision });
  }
  /** Inject any engine event (approval requests, errors…) as if the CLI emitted it. */
  emitNorm(ev: NormEvent): void {
    this.events.emit(ev);
  }
  async compact(): Promise<void> {}
  async setModel(): Promise<void> {}
  async close(handle: SessionHandle): Promise<void> {
    this.active.delete(handle.sessionId);
  }
  async readQuota(): Promise<QuotaSnapshot[]> {
    return [];
  }
  async listModels(): Promise<BackendModelList> {
    return { backend: this.backend, models: [], fetchedAt: 0, error: null };
  }
  compactMode(): 'native' | 'summary_relay' {
    return 'native';
  }
  isTurnActive(handle: SessionHandle): boolean {
    return this.active.has(handle.sessionId);
  }
  async shutdown(): Promise<void> {}
}

export function makeEnv(
  limits: {
    maxGlobal?: number;
    maxPerBackend?: number;
    maxReviewRounds?: number;
    aiReviewer?: AiCommandReviewer;
    commandRunner?: CommandRunner;
    worktreeRoot?: string;
    environmentConfine?: Confine;
    environmentTimeoutMs?: number;
  } = {},
) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-flow-'));
  const store = new Store(':memory:');
  const claude = new FlowAdapter('claude-code', 'native');
  const codex = new FlowAdapter('codex', 'native');
  const agy = new FlowAdapter('antigravity', 'native');
  const worktrees = new WorktreeManager(store, { worktreeRoot: limits.worktreeRoot ?? path.join(tmpDir, 'wt') });
  const orch = new Orchestrator(store, { 'claude-code': claude, codex, antigravity: agy }, worktrees, null, {
    maxGlobalConcurrent: limits.maxGlobal ?? 3,
    maxPerBackendConcurrent: limits.maxPerBackend ?? 2,
    aiReviewer: limits.aiReviewer,
    commandRunner: limits.commandRunner,
    environmentConfine: limits.environmentConfine,
    environmentTimeoutMs: limits.environmentTimeoutMs,
    maxReviewRounds: limits.maxReviewRounds,
  });
  const emitted: { event: EventName; payload: KernelEvents[EventName] }[] = [];
  orch.onEvent((event, payload) => emitted.push({ event, payload }));
  return {
    store,
    orch,
    claude,
    codex,
    agy,
    emitted,
    worktrees,
    cleanup: async () => {
      await orch.shutdown();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

export type Env = ReturnType<typeof makeEnv>;

export function useEnv(t: TestContext, limits?: Parameters<typeof makeEnv>[0]): Env {
  const env = makeEnv(limits);
  t.after(env.cleanup);
  return env;
}

export async function newTask(env: Env, backend: BackendKind) {
  const snap = await env.orch.createTask({
    title: '信息流',
    projectDir: null,
    lead: { backend, modelId: 'm', effort: null },
    permission: 'ask',
  });
  return { taskId: snap.task.id, leadId: snap.task.leadSeatId };
}

export function send(
  env: Env,
  taskId: TaskId,
  text: string,
  clientMessageId: string,
  extra: Partial<Parameters<Orchestrator['sendMessage']>[0]> = {},
) {
  return env.orch.sendMessage({ taskId, text, mentions: [], focusSeatId: null, clientMessageId, ...extra });
}

export function board(env: Env, taskId: TaskId): BoardRecord[] {
  return env.store.board.page(taskId, undefined, 200);
}

export function makeFakeAdapters(autoFinish = true): Record<BackendKind, FlowAdapter> {
  const claude = new FlowAdapter('claude-code', 'native');
  const codex = new FlowAdapter('codex', 'native');
  const agy = new FlowAdapter('antigravity', 'native');
  claude.autoFinish = codex.autoFinish = agy.autoFinish = autoFinish;
  return { 'claude-code': claude, codex, antigravity: agy };
}

export const flush = (ms = 10) => new Promise<void>((r) => setTimeout(r, ms));

export async function hireSeats(
  orch: Orchestrator,
  taskId: TaskId,
  leadSeatId: import('@swarmide/shared').SeatId,
  specs: Array<{ handle: string; access: 'read' | 'write'; backend: BackendKind; modelId: string; checks?: string[] }>,
) {
  const rows = specs.map((s) => ({
    handle: s.handle,
    access: s.access,
    permission: (s.access === 'read' ? 'read_only' : 'auto_edit') as import('@swarmide/shared').PermissionProfile,
    model: { backend: s.backend, modelId: s.modelId, effort: null },
    charter: { responsibility: s.handle, deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
    checks: s.checks ?? [],
  }));
  const { proposalSeq } = orch.proposeStaffing(taskId, leadSeatId, 'hire', rows);
  const { seats } = await orch.decideStaffing({ taskId, proposalSeq, decision: 'approve' });
  return seats;
}
