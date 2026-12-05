/**
 * Test-only in-memory real-kernel harness for desktop renderer tests.
 * Drives REAL SQLite (`:memory:`) Store + Orchestrator + RpcDispatcher + MessagePortKernelClient + FakeKernelAdapter.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { act, cleanup, waitFor } from '@testing-library/react';
import { afterEach } from 'vitest';
import {
  formatLocalDateTime,
  type AbsPath, type ApprovalDecision, type ApprovalId, type Assignment, type AssignmentId,
  type BackendKind, type BackendModelList, type BoardEvent, type BoardSeq, type CandidateId,
  type CommandName, type CommandParams, type CommandResult, type EngineCapabilities,
  type EngineSessionId, type EventName, type KernelClient, type ModelRef, type NormEvent,
  type PermissionProfile, type ProjectId, type QuotaBlockedGatePayload, type QuotaSnapshot,
  type ReviewBlocker, type ReviewEscalationPayload, type RpcEvents, type RpcFrame, type Seat,
  type SeatCharter, type SeatId, type SessionHandle, type SessionOpenOptions, type StaffingRow,
  type StopReason, type TalentCandidate, type TaskId, type TurnId, type UserTurnInput,
} from '@swarmide/shared';
import type { AdapterControl, KernelAdapter } from '../../../../../packages/kernel/src/adapters/types';
import { Store } from '../../../../../packages/kernel/src/db/store';
import { Orchestrator, type OrchestratorOptions } from '../../../../../packages/kernel/src/orchestrator/orchestrator';
import { RosterSync } from '../../../../../packages/kernel/src/roster/roster';
import { RpcDispatcher, type AttachedConnection } from '../../../../../packages/kernel/src/rpc/dispatcher';
import { Emitter } from '../../../../../packages/kernel/src/util/emitter';
import { WorktreeManager } from '../../../../../packages/kernel/src/worktree/manager';
import type { SwarmDesktopApi } from '../../shared/desktopApi';
import { MessagePortKernelClient } from '../kernel/messagePortClient';

const asTaskId = (s: string) => s as TaskId;
const asSeatId = (s: string) => s as SeatId;
const asSessionId = (s: string) => s as EngineSessionId;
const asProjectId = (s: string) => s as ProjectId;
const asCandidateId = (s: string) => s as CandidateId;
const asAssignmentId = (s: string) => s as AssignmentId;
const asAbsPath = (s: string) => s as AbsPath;

const DEFAULT_MODEL_LISTS: Record<BackendKind, BackendModelList['models']> = {
  'claude-code': [
    { modelId: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'max'], isDefault: true, windowTokens: 1_000_000 },
    { modelId: 'claude-sonnet-5-5', label: 'Sonnet 5.5', efforts: ['low', 'medium', 'high'], isDefault: false, windowTokens: 1_000_000 },
  ],
  codex: [
    { modelId: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', efforts: ['low', 'medium', 'high', 'xhigh'], isDefault: true, windowTokens: 258_400 },
    { modelId: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high'], isDefault: false, windowTokens: 258_400 },
  ],
  antigravity: [
    { modelId: 'gemini-4-neon-high', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], isDefault: true, windowTokens: 1_048_576 },
    { modelId: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high'], isDefault: false, windowTokens: 1_048_576 },
  ],
};

function defaultQuotasFor(backend: BackendKind, now: number): QuotaSnapshot[] {
  const cfg = backend === 'claude-code'
    ? { group: null, plan: 'Claude Max', w1: ['five_hour', 0.24, 2.4] as const, w2: ['seven_day', 0.19, 4.2] as const }
    : backend === 'codex'
      ? { group: null, plan: 'ChatGPT Plus', w1: ['primary', 0.31, 3.1] as const, w2: ['secondary', 0.08, 5.5] as const }
      : { group: 'Gemini Models', plan: 'Google AI Ultra', w1: ['gemini-5h', 0.14, 4.1] as const, w2: ['gemini-weekly', 0.11, 6.0] as const };
  return [{
    backend, group: cfg.group, plan: cfg.plan, provenance: 'reported', fetchedAt: now,
    windows: [
      { name: cfg.w1[0], windowMinutes: 300, usedFraction: cfg.w1[1], resetsAt: now + cfg.w1[2] * 3600_000, status: 'allowed' },
      { name: cfg.w2[0], windowMinutes: 10080, usedFraction: cfg.w2[1], resetsAt: now + cfg.w2[2] * 86400_000, status: 'allowed' },
    ],
  }];
}

export const DEFAULT_TALENT: TalentCandidate[] = [
  { id: asCandidateId('cand-opus'), name: 'Opus 5.5', model: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, strengths: '长程任务稳定、高难度重构与架构拆解强、UI 配色与留白审美好', weaknesses: '响应速度较慢；偶发细节遗漏，适合搭配独立审查官', available: true, rosterAnchor: 'claude-opus-5-5' },
  { id: asCandidateId('cand-sonnet'), name: 'Sonnet 5.5', model: { backend: 'claude-code', modelId: 'claude-sonnet-5-5', effort: 'medium' }, strengths: '前端组件与日常编码性价比高、工具链稳定、CLI 原生只读可靠', weaknesses: '极复杂跨模块推理弱于 Opus 5.5', available: true, rosterAnchor: 'claude-sonnet-5-5' },
  { id: asCandidateId('cand-astra'), name: 'GPT-6.2-Astra', model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, strengths: '后端系统工程、代码审查抓真 bug 精准、边界推理扎实', weaknesses: '审查偏细报告较多；长编码偶有提前收工倾向', available: true, rosterAnchor: 'gpt-6.2-astra' },
  { id: asCandidateId('cand-sol'), name: 'GPT-6.2-Sol', model: { backend: 'codex', modelId: 'gpt-6.2-sol', effort: 'medium' }, strengths: '中速高命中率静态分析与单测补齐、seatbelt 沙箱只读硬隔离', weaknesses: '超大上下文长程规划弱于 Astra high', available: true, rosterAnchor: 'gpt-6.2-sol' },
  { id: asCandidateId('cand-neon'), name: 'Gemini 4 Neon', model: { backend: 'antigravity', modelId: 'gemini-4-neon-high', effort: 'high' }, strengths: '发散创意、交互动效头脑风暴、视觉与文案丰富，1M 窗口', weaknesses: '无 CLI 层强制只读（需宿主拒绝审批保障），无回合内原生插话', available: true, rosterAnchor: 'gemini-4-neon' },
  { id: asCandidateId('cand-hydrogen'), name: 'Gemini 4 Hydrogen', model: { backend: 'antigravity', modelId: 'gemini-4-hydrogen-medium', effort: 'medium' }, strengths: '快速检索与文档归纳、成本极低、大文件速览快', weaknesses: '复杂代码写入不如主力模型稳定', available: true, rosterAnchor: 'gemini-4-hydrogen' },
];

export class FakeKernelAdapter implements KernelAdapter {
  readonly capabilities: EngineCapabilities;
  private readonly events = new Emitter<NormEvent>();
  private readonly controls = new Emitter<AdapterControl>();
  private nextTurn = 1;
  private nextNative = 1;
  private readonly active = new Map<EngineSessionId, TurnId>();
  readonly sent: { handle: SessionHandle; input: UserTurnInput; turnId: TurnId }[] = [];
  readonly steered: { handle: SessionHandle; input: UserTurnInput }[] = [];
  readonly interrupts: EngineSessionId[] = [];
  readonly approvalAnswers: { id: string; decision: ApprovalDecision }[] = [];
  failSteer = false;
  autoFinishInterrupt = true;
  clock = 10_000;
  models: BackendModelList['models'];
  quotas: QuotaSnapshot[];

  constructor(readonly backend: BackendKind, capOverrides: Partial<EngineCapabilities> = {}) {
    const isAgy = backend === 'antigravity';
    this.capabilities = {
      backend,
      cliVersion: backend === 'claude-code' ? '2.1.330' : backend === 'codex' ? '0.172.0' : '1.5.23',
      protocolVersion: backend === 'claude-code' ? 'stream-json' : backend === 'codex' ? 'app-server' : 'ACP v1',
      streaming: true, steer: isAgy ? 'queued_next_turn' : 'native', interrupt: true,
      interruptKillsTools: backend !== 'codex', compact: 'native', resume: true, hostApprovals: true,
      mcpInjection: true, contextUsage: 'reported', contextWindow: 'reported',
      quota: backend === 'claude-code' ? 'push' : 'poll', liveModelSwitch: backend !== 'claude-code',
      readOnlyEnforcement: isAgy ? 'host_only' : 'cli', sandbox: isAgy ? 'none' : 'cli',
      ...capOverrides,
    };
    this.models = DEFAULT_MODEL_LISTS[backend].map((m) => ({ ...m, efforts: [...m.efforts] }));
    this.quotas = defaultQuotasFor(backend, Date.now());
  }

  onEvent(l: (e: NormEvent) => void) { return this.events.on(l); }
  onControl(l: (c: AdapterControl) => void) { return this.controls.on(l); }
  private base(h: SessionHandle) { this.clock += 10; return { sessionId: h.sessionId, backend: this.backend, turnId: this.active.get(h.sessionId) ?? null, at: this.clock }; }
  async probe() { return this.capabilities; }
  async open(opts: SessionOpenOptions): Promise<SessionHandle> {
    return { sessionId: opts.sessionId, backend: this.backend, nativeId: opts.resumeNativeId ?? `${this.backend}_n${this.nextNative++}`, pid: 4000 };
  }
  async send(handle: SessionHandle, input: UserTurnInput): Promise<TurnId> {
    const turnId = `t${this.nextTurn++}` as TurnId;
    this.active.set(handle.sessionId, turnId);
    this.sent.push({ handle, input, turnId });
    this.events.emit({ ...this.base(handle), type: 'turn_started' });
    return turnId;
  }
  text(handle: SessionHandle, text: string) { this.events.emit({ ...this.base(handle), type: 'text_delta', messageId: 'm', text }); }
  tool(handle: SessionHandle, id: string, status: 'in_progress' | 'completed', output?: string) {
    this.events.emit(status === 'in_progress'
      ? { ...this.base(handle), type: 'tool_call', toolCallId: id, name: 'Read', kind: 'read', title: `Read ${id}`, input: { file: id }, status }
      : { ...this.base(handle), type: 'tool_update', toolCallId: id, status, output });
  }
  finish(handle: SessionHandle, stopReason: StopReason = 'end_turn') {
    const b = this.base(handle);
    this.active.delete(handle.sessionId);
    this.events.emit({ ...b, type: 'turn_end', stopReason, totals: null, durationMs: 5 });
  }
  async steer(handle: SessionHandle, input: UserTurnInput) {
    if (this.capabilities.steer !== 'native' || this.failSteer) throw new Error('steer rejected');
    this.steered.push({ handle, input });
  }
  async interrupt(handle: SessionHandle) {
    this.interrupts.push(handle.sessionId);
    if (this.autoFinishInterrupt && this.active.has(handle.sessionId)) setTimeout(() => this.finish(handle, 'interrupted'), 0);
  }
  async respondApproval(_h: SessionHandle, id: string, decision: ApprovalDecision) { this.approvalAnswers.push({ id, decision }); }
  emitNorm(ev: NormEvent) { this.events.emit(ev); }
  async compact() {}
  async setModel() {}
  async close(h: SessionHandle) { this.active.delete(h.sessionId); }
  async readQuota() { return this.quotas.map((q) => ({ ...q, windows: q.windows.map((w) => ({ ...w })) })); }
  async listModels(): Promise<BackendModelList> { return { backend: this.backend, models: this.models.map((m) => ({ ...m, efforts: [...m.efforts] })), fetchedAt: Date.now(), error: null }; }
  compactMode(): 'native' | 'summary_relay' { return 'native'; }
  isTurnActive(h: SessionHandle) { return this.active.has(h.sessionId); }
  async shutdown() {}
}

export interface KernelTestHarnessOptions {
  withTempDir?: boolean;
  capabilities?: Partial<Record<BackendKind, Partial<EngineCapabilities>>>;
  seedTalent?: boolean;
  seedQuotas?: boolean;
  orchestratorOptions?: OrchestratorOptions;
}

export interface KernelTestHarness {
  readonly store: Store; readonly orch: Orchestrator; readonly rpc: RpcDispatcher;
  readonly client: MessagePortKernelClient; readonly frames: RpcFrame[];
  readonly adapters: Record<BackendKind, FakeKernelAdapter>;
  readonly claude: FakeKernelAdapter; readonly codex: FakeKernelAdapter; readonly agy: FakeKernelAdapter;
  readonly worktrees: WorktreeManager; readonly roster: RosterSync; readonly tempDir: string | null;
  startRunningTurn: (taskId: TaskId, seatId: SeatId, prompt?: string) => Promise<{ handle: SessionHandle; turnId: TurnId; adapter: FakeKernelAdapter }>;
  triggerApproval: (taskId: TaskId, seatId: SeatId, opts: { nativeRequestId?: string; title: string; command: string | null; paths?: string[]; rawInput?: unknown; ensureAskable?: boolean }) => Promise<ApprovalId>;
  proposeStaffing: (taskId: TaskId, rationale: string, rows: StaffingRow[]) => Promise<BoardSeq>;
  triggerQuotaBlocked: (taskId: TaskId, seatId: SeatId, resetsAt: number | null) => BoardEvent;
  dispose: () => Promise<void>;
}

const activeHarnesses = new Set<KernelTestHarness>();
const activeTempDirs = new Set<string>();

afterEach(async () => {
  cleanup();
  for (const h of [...activeHarnesses]) { activeHarnesses.delete(h); await h.dispose().catch(() => {}); }
  for (const d of [...activeTempDirs]) { activeTempDirs.delete(d); try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} }
});

export function createKernelTestHarness(opts: KernelTestHarnessOptions = {}): KernelTestHarness {
  const tempDir = opts.withTempDir ? fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-ui-test-')) : null;
  const store = new Store(':memory:');
  const claude = new FakeKernelAdapter('claude-code', opts.capabilities?.['claude-code']);
  const codex = new FakeKernelAdapter('codex', opts.capabilities?.codex);
  const agy = new FakeKernelAdapter('antigravity', opts.capabilities?.antigravity);
  const adapters: Record<BackendKind, FakeKernelAdapter> = { 'claude-code': claude, codex, antigravity: agy };
  const worktrees = new WorktreeManager(store, { worktreeRoot: tempDir ? path.join(tempDir, 'wt') : '/nonexistent/swarmide-test-wt' });
  const roster = new RosterSync(store, { rosterPath: tempDir ? path.join(tempDir, 'roster.md') : '/nonexistent/swarmide-test-roster.md' });

  if (opts.seedTalent !== false) for (const c of DEFAULT_TALENT) store.upsertCandidate(c);
  if (opts.seedQuotas !== false) for (const a of Object.values(adapters)) for (const q of a.quotas) store.insertQuota(q);

  const orch = new Orchestrator(store, adapters, worktrees, roster, null, {
    maxGlobalConcurrent: 8, maxPerBackendConcurrent: 4, pingpongLimit: 12, ...opts.orchestratorOptions,
  });
  const frames: RpcFrame[] = [];
  let receive: (frame: RpcFrame) => void = () => {};
  const rpc = new RpcDispatcher(orch);
  const connection: AttachedConnection = rpc.attach((frame) => receive(structuredClone(frame)));
  const desktopApi = {
    onKernelFrame(l: (f: RpcFrame) => void) { receive = l; return () => { receive = () => {}; }; },
    sendKernelFrame(f: RpcFrame) { frames.push(f); void connection.handleFrame(structuredClone(f)); },
  } satisfies Pick<SwarmDesktopApi, 'onKernelFrame' | 'sendKernelFrame'>;
  const client = new MessagePortKernelClient({ desktopApi: desktopApi as SwarmDesktopApi });

  let disposed = false, seqNonce = 1;

  const startRunningTurn: KernelTestHarness['startRunningTurn'] = async (taskId, seatId, prompt = '请开始处理') => {
    const seat = store.getSeat(taskId, seatId);
    if (!seat) throw new Error(`Seat ${seatId} not found in task ${taskId}`);
    const adapter = adapters[seat.model.backend];
    const beforeLen = adapter.sent.length;
    const isLead = store.getTask(taskId)?.leadSeatId === seatId;
    const res = orch.sendMessage(isLead
      ? { taskId, text: prompt, mentions: [], focusSeatId: null, clientMessageId: `harness-turn-${seqNonce++}` }
      : { taskId, text: `@${seat.handle} ${prompt}`, mentions: [{ seatId, handle: seat.handle, start: 0, end: seat.handle.length + 1 }], focusSeatId: null, clientMessageId: `harness-turn-${seqNonce++}` });
    if (!res.ok) throw new Error(`Failed to start turn: ${JSON.stringify(res.rejections)}`);
    await waitFor(() => { if (adapter.sent.length <= beforeLen) throw new Error(`Waiting for ${seat.handle} turn`); });
    const entry = adapter.sent[adapter.sent.length - 1]!;
    return { handle: entry.handle, turnId: entry.turnId, adapter };
  };

  const triggerApproval: KernelTestHarness['triggerApproval'] = async (taskId, seatId, aOpts) => {
    const seat = store.getSeat(taskId, seatId);
    if (!seat) throw new Error(`Seat ${seatId} not found in task ${taskId}`);
    const origPerm = seat.permission;
    if (aOpts.ensureAskable && seat.permission === 'read_only') store.updateSeat(taskId, seatId, { permission: 'ask' });
    const adapter = adapters[seat.model.backend];
    let entry = [...adapter.sent].reverse().find((s) => {
      const sess = store.getSession(s.handle.sessionId);
      return sess && sess.taskId === taskId && sess.seatId === seatId && adapter.isTurnActive(s.handle);
    });
    if (!entry) {
      const started = await startRunningTurn(taskId, seatId, `触发审批：${aOpts.title}`);
      entry = { handle: started.handle, input: { text: '' }, turnId: started.turnId };
    }
    const beforeIds = new Set(store.pendingApprovals(taskId).map((a) => a.id));
    adapter.emitNorm({
      type: 'approval_request', sessionId: entry.handle.sessionId, turnId: entry.turnId, backend: entry.handle.backend,
      at: Date.now(), nativeRequestId: aOpts.nativeRequestId ?? `req-${seqNonce++}`, toolCallId: null,
      title: aOpts.title, command: aOpts.command, paths: aOpts.paths ?? [], options: [],
      rawInput: aOpts.rawInput ?? { tool: 'Bash', kind: 'command', swarmTool: false, input: { command: aOpts.command ?? '' } },
    });
    let createdId: ApprovalId | null = null;
    await waitFor(() => {
      const next = store.pendingApprovals(taskId).find((a) => !beforeIds.has(a.id));
      if (!next) throw new Error(`Approval not created for ${aOpts.title}`);
      createdId = next.id;
    });
    if (aOpts.ensureAskable && origPerm !== seat.permission) store.updateSeat(taskId, seatId, { permission: origPerm });
    return createdId!;
  };

  const proposeStaffing: KernelTestHarness['proposeStaffing'] = async (taskId, rationale, rows) => {
    const task = store.getTask(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);
    return ((await orch.handleMcpTool({ taskId, seatId: task.leadSeatId, role: 'lead' }, 'propose_staffing', { rationale, rows })) as { proposalSeq: BoardSeq }).proposalSeq;
  };

  const triggerQuotaBlocked: KernelTestHarness['triggerQuotaBlocked'] = (taskId, seatId, resetsAt) => {
    const seat = store.getSeat(taskId, seatId);
    if (!seat) throw new Error(`Seat ${seatId} not found in task ${taskId}`);
    const now = Date.now();
    const when = resetsAt !== null ? `预计 ${formatLocalDateTime(resetsAt, now)} 恢复` : '恢复时间未知';
    const reason = `@${seat.handle} 的 ${seat.model.backend} 额度已用完（${when}）。可以换成其他有额度的模型，或等额度恢复。`;
    const payload: QuotaBlockedGatePayload = { type: 'quota_blocked', status: 'pending', seatId, seatHandle: seat.handle, backend: seat.model.backend, modelId: seat.model.modelId, resetsAt, reason };
    let ev!: BoardEvent;
    store.tx(() => {
      store.updateSeat(taskId, seatId, { runtime: 'quota_blocked', statusReason: `${seat.model.backend} 额度已耗尽` });
      ev = store.appendEvent({ taskId, kind: 'gate', from: { kind: 'kernel' }, body: reason, payload, createdAt: now });
      store.touchTask(taskId, now);
    });
    return ev;
  };

  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    activeHarnesses.delete(harness);
    client.dispose(); connection.detach(); await orch.shutdown(); store.close();
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  };

  const harness: KernelTestHarness = {
    store, orch, rpc, client, frames, adapters, claude, codex, agy, worktrees, roster, tempDir,
    startRunningTurn, triggerApproval, proposeStaffing, triggerQuotaBlocked, dispose,
  };
  activeHarnesses.add(harness);
  return harness;
}

export function wrapKernelClient(
  base: KernelClient,
  overrideCall?: <M extends CommandName>(method: M, params: CommandParams<M>, fallback: () => Promise<CommandResult<M>>) => Promise<CommandResult<M>>,
) {
  const listeners = new Map<string, Set<(p: never, seq: number) => void>>();
  const calls: { method: CommandName; params: unknown }[] = [];
  let seqCounter = 800;
  const client: KernelClient = {
    call: <M extends CommandName>(method: M, params: CommandParams<M>) => {
      calls.push({ method, params });
      return overrideCall ? overrideCall(method, params, () => base.call(method, params)) : base.call(method, params);
    },
    on: <E extends EventName>(ev: E, cb: (p: RpcEvents[E], seq: number) => void) => {
      const key = ev as string;
      const set = listeners.get(key) ?? new Set();
      listeners.set(key, set);
      set.add(cb as (p: never, seq: number) => void);
      const unsub = base.on(ev, cb);
      return () => { set.delete(cb as (p: never, seq: number) => void); unsub(); };
    },
  };
  const emit = <E extends EventName>(ev: E, payload: RpcEvents[E], explicitSeq?: number) => {
    const seq = explicitSeq ?? ++seqCounter;
    act(() => { for (const cb of listeners.get(ev as string) ?? []) cb(payload as never, seq); });
  };
  return { client, emit, calls };
}

export function withRpcOverrides(
  base: KernelClient,
  overrides: Partial<{ [M in CommandName]: (result: CommandResult<M>, params: CommandParams<M>) => CommandResult<M> | Promise<CommandResult<M>> }>,
): KernelClient {
  return {
    call: async <M extends CommandName>(method: M, params: CommandParams<M>) => {
      const result = await base.call(method, params);
      const fn = overrides[method] as ((r: CommandResult<M>, p: CommandParams<M>) => CommandResult<M> | Promise<CommandResult<M>>) | undefined;
      return fn ? await fn(result, params) : result;
    },
    on: (ev, cb) => base.on(ev, cb),
  };
}

function makeSeat(
  taskId: TaskId, id: SeatId, handle: string, role: 'lead' | 'member', model: ModelRef,
  permission: PermissionProfile, access: 'read' | 'write', createdAt: number,
  charter: Partial<SeatCharter> = {}, candidateId: CandidateId | null = null,
): Seat {
  return {
    id, taskId, handle, role, model, permission, access, lifecycle: 'active', runtime: 'idle',
    checks: [], candidateId, currentSessionId: null, worktree: null, lastReadSeq: null, statusReason: null,
    createdAt, dismissedAt: null,
    charter: {
      responsibility: charter.responsibility ?? `${handle} 职责`,
      deliverables: charter.deliverables ?? [], ownedPaths: charter.ownedPaths ?? [],
      forbidden: charter.forbidden ?? [], autoApproveCommands: charter.autoApproveCommands ?? [],
    },
  };
}

export interface StandardWorkspaceSeed {
  taskUiId: TaskId; taskSoloId: TaskId; taskReplayId: TaskId | null; projectDir: AbsPath;
  leadId: SeatId; ideaId: SeatId; backendId: SeatId; designerId: SeatId; reviewerId: SeatId; soloLeadId: SeatId;
  regularApprovalId: ApprovalId; hardGateApprovalId: ApprovalId; staffingSeq: BoardSeq; escalationSeq: BoardSeq;
}

export async function seedStandardWorkspace(
  harness: KernelTestHarness,
  opts: { projectDir?: string; includeReviewReplay?: boolean; withoutPendingItems?: boolean } = {},
): Promise<StandardWorkspaceSeed> {
  const { store } = harness;
  const now = Date.now();
  const projectDir = asAbsPath(opts.projectDir ?? '/Users/dev/code/cast');
  const projectId = store.upsertProject(asProjectId('proj-cast'), projectDir, null, now - 6000_000);
  const taskUiId = asTaskId('task-ui-polish');
  const [leadId, ideaId, backendId, designerId, reviewerId] = ['seat-t1-lead', 'seat-t1-idea', 'seat-t1-backend', 'seat-t1-designer', 'seat-t1-reviewer'].map(asSeatId) as [SeatId, SeatId, SeatId, SeatId, SeatId];
  const leadSessId = asSessionId('sess-t1-lead');

  store.tx(() => {
    store.insertTask({ id: taskUiId, title: '打开预览，我要调UI', projectId, projectDir, status: 'active', leadSeatId: leadId, createdAt: now - 5400_000, updatedAt: now - 45_000 });
    store.updateTask(taskUiId, { integrationBranch: 'cast/w83f096eb-0151-ui', baseSha: '88dc6ec' }, now - 45_000);
    const isGit = fs.existsSync(path.join(projectDir, '.git'));
    store.updateTaskExt(taskUiId, { nonGit: !isGit, repoRoot: isGit ? projectDir : null, targetBranch: isGit ? 'main' : null });

    store.insertSeat(makeSeat(taskUiId, leadId, '主理', 'lead', { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'medium' }, 'auto_edit', 'write', now - 5400_000, { responsibility: '任务拆解、招聘提案、跨模型编排与验收集成' }, asCandidateId('cand-opus')));
    store.insertSeat(makeSeat(taskUiId, ideaId, '点子王', 'member', { backend: 'antigravity', modelId: 'gemini-4-neon-high', effort: 'high' }, 'read_only', 'read', now - 2500_000, { responsibility: '交互动效创意与微交互细节方案对比' }, asCandidateId('cand-neon')));
    store.insertSeat(makeSeat(taskUiId, backendId, '后端大师', 'member', { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, 'auto_edit', 'write', now - 2450_000, { responsibility: '实现动效状态同步接口与并发防抖缓存', ownedPaths: ['src/server/**'] }, asCandidateId('cand-astra')));
    store.insertSeat(makeSeat(taskUiId, designerId, '前端设计师', 'member', { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, 'auto_edit', 'write', now - 2420_000, { responsibility: '打磨卡片阴影、留白比例与微交互弹簧曲线', ownedPaths: ['src/ui/**'] }, asCandidateId('cand-opus')));
    store.insertSeat(makeSeat(taskUiId, reviewerId, '审查官', 'member', { backend: 'codex', modelId: 'gpt-6.2-sol', effort: 'medium' }, 'read_only', 'read', now - 2400_000, { responsibility: '独立只读审查后端与前端交付物' }, asCandidateId('cand-sol')));
    store.setChecks(taskUiId, reviewerId, [backendId, designerId]);

    store.insertSession({
      id: leadSessId, taskId: taskUiId, seatId: leadId, backend: 'claude-code', nativeId: 'cc-9a14e2-seed',
      model: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'medium' }, cwd: projectDir, state: 'ready',
      successionReason: null, previousSessionId: null, pid: 48210, createdAt: now - 5400_000, closedAt: null,
      context: { usedTokens: 58_200, windowTokens: 750_000, fraction: 58_200 / 750_000, usedProvenance: 'reported', windowProvenance: 'reported', updatedAt: now - 60_000 },
      rate: { tokensPerSecond: 64, basis: 'live', provenance: 'reported', updatedAt: now - 60_000 },
    });
    store.updateSeat(taskUiId, leadId, { currentSessionId: leadSessId });

    for (const [sid, sub, br, head, age] of [
      [null, '_integration', 'cast/w83f096eb-0151-ui', 'c4f92a1', 3600_000],
      [backendId, 'backend-master', 'swarm/w83f096eb/backend-master', 'e71a9d4', 2400_000],
      [designerId, 'frontend-designer', 'swarm/w83f096eb/frontend-designer', 'f03d12b', 2300_000],
    ] as const) {
      store.insertWorktree({ taskId: taskUiId, seatId: sid, repoRoot: projectDir, path: asAbsPath(`${projectDir}/.worktrees/${sub}`), branch: br, baseSha: '88dc6ec', headSha: head, dirty: false, clonedDeps: ['node_modules'], state: 'ready', createdAt: now - age });
    }

    for (const sid of [ideaId, backendId, designerId, reviewerId]) {
      const s = store.getSeat(taskUiId, sid)!;
      store.upsertWorkspaceMember({ projectDir, handle: s.handle, charter: s.charter, model: s.model, permission: s.permission, access: s.access, candidateId: s.candidateId, checksHandles: sid === reviewerId ? ['后端大师', '前端设计师'] : [], sourceTaskId: taskUiId, sourceSeatId: sid }, s.createdAt);
    }

    store.appendEvent({ taskId: taskUiId, kind: 'user_message', from: { kind: 'user' }, body: '帮我一起打磨卡片动效与并发状态同步', createdAt: now - 3600_000 });
    store.appendEvent({ taskId: taskUiId, kind: 'agent_message', from: { kind: 'seat', seatId: leadId }, fromSnapshot: { handle: '主理', modelId: 'claude-opus-5-5', backend: 'claude-code' }, body: '收到，已安排 @后端大师 与 @前端设计师 并行推进，@审查官 独立把关。', createdAt: now - 3500_000 });

    const mkAsg = (id: string, seatId: SeatId, brief: string, state: Assignment['state'], reviewRound: number, deliverySha: string | null, ageMin: number, createdMin = ageMin + 30): Assignment => ({
      id: asAssignmentId(id), taskId: taskUiId, seatId, brief, state, reviewRound, checkerSeatIds: [reviewerId], deliverySha,
      createdAt: now - createdMin * 60_000, updatedAt: now - ageMin * 60_000,
    });
    store.insertAssignment(mkAsg('asg-ui-1', backendId, 'motionState 增加乐观并发校验', 'changes_requested', 1, 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', 6));
    store.insertVerdict('verd-ui-1', {
      assignmentId: asAssignmentId('asg-ui-1'), taskId: taskUiId, checkerSeatId: reviewerId, round: 1,
      reviewedSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', verdict: 'changes_requested', suggestions: [], createdAt: now - 6 * 60_000,
      blockers: [
        { file: 'src/server/motionState.ts', line: 134, why: '版本冲突时抛出的错误没有携带当前 revision，调用方无法重试', repro: 'npm test -- motionState：并发 patch 用例' },
        { file: 'src/server/motionState.ts', line: 140, why: 'emitDelta 在 set 之前调用，订阅者会读到旧状态', repro: '订阅后连续 patch 两次，观察回调参数' },
      ],
    });
    store.insertAssignment(mkAsg('asg-ui-2', designerId, '卡片展开/收起动效', 'in_review', 1, 'b2c3d4e5f60718293a4b5c6d7e8f901234567890', 3));
    store.insertAssignment(mkAsg('asg-ui-3', backendId, 'API 入参校验', 'accepted', 2, 'c3d4e5f60718293a4b5c6d7e8f90123456789012', 20));
    store.insertAssignment(mkAsg('asg-ui-5', designerId, '空状态插画（尚未提交）', 'working', 0, null, 1, 51));
    store.insertAssignment(mkAsg('asg-backend-motion', backendId, 'motionState 并发版本锁', 'escalated', 2, 'e71a9d4000000000000000000000000000000000', 10, 55));
  });

  let regularApprovalId = '' as ApprovalId, hardGateApprovalId = '' as ApprovalId, staffingSeq = 0 as BoardSeq, escalationSeq = 0 as BoardSeq;
  if (!opts.withoutPendingItems) {
    regularApprovalId = await harness.triggerApproval(taskUiId, reviewerId, { nativeRequestId: 'codex-req-771', title: '运行动效帧率基准测试脚本', command: 'npm run bench:motion -- --frames 120', paths: ['scripts/bench-motion.mjs'], ensureAskable: true });
    hardGateApprovalId = await harness.triggerApproval(taskUiId, backendId, { nativeRequestId: 'codex-req-788', title: '清理工作树外临时基准目录（触发硬门禁）', command: 'rm -rf /tmp/cast-bench-cache', paths: ['/tmp/cast-bench-cache'] });
    store.updateSeat(taskUiId, backendId, { runtime: 'running' });
    staffingSeq = await harness.proposeStaffing(taskUiId, '本次 UI 动效调优需要并发覆盖前端微交互、后端状态同步与独立审查，建议先补充 1 位动效测试专员。', [{
      handle: '动效验测',
      charter: { responsibility: '采集 60fps 帧耗时与首屏渲染指标，给出可复现报告', deliverables: ['帧率对比表', '掉帧复现脚本'], ownedPaths: [], forbidden: ['直接修改业务源码'], autoApproveCommands: ['npm run bench:motion'] },
      model: { backend: 'antigravity', modelId: 'gemini-4-hydrogen-medium', effort: 'medium' },
      permission: 'read_only', access: 'read', checks: ['前端设计师'], candidateId: asCandidateId('cand-hydrogen'),
    }]);
    const escPayload: ReviewEscalationPayload = {
      type: 'review_escalation', status: 'pending', assignmentId: 'asg-backend-motion', authorHandle: '后端大师', checkerHandle: '审查官', round: 2,
      reviewedSha: 'e71a9d4000000000000000000000000000000000',
      blockers: [{ file: 'src/server/motionState.ts', line: 142, repro: '连续 20ms 内两次 PATCH /api/motion-state，第 1 次慢请求晚于第 2 次返回时覆盖最新配置', why: '缺少单调版本号（revision）乐观锁校验，高并发切换配置会产生脏写回退' }],
      suggestions: ['可将默认节流窗口从 120ms 抽到常量 MOTION_SYNC_DEBOUNCE_MS 便于单测覆盖'],
    };
    escalationSeq = store.appendEvent({ taskId: taskUiId, kind: 'gate', from: { kind: 'kernel' }, body: '审查已达第 2 轮仍有 1 条阻断项，已升级为用户决策卡。', payload: escPayload, createdAt: now - 30_000 }).seq;
    store.touchTask(taskUiId, now);
  } else {
    store.updateSeat(taskUiId, backendId, { runtime: 'running' });
  }

  const taskSoloId = asTaskId('task-solo-cache');
  const soloLeadId = asSeatId('seat-t2-lead');
  store.tx(() => {
    store.insertTask({ id: taskSoloId, title: '快速排查构建缓存问题', projectId, projectDir, status: 'active', leadSeatId: soloLeadId, createdAt: now - 7200_000, updatedAt: now - 120_000 });
    store.insertSeat(makeSeat(taskSoloId, soloLeadId, '主理', 'lead', { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'medium' }, 'auto_edit', 'write', now - 7200_000, { responsibility: '单人对话快速排查' }, asCandidateId('cand-opus')));
    store.appendEvent({ taskId: taskSoloId, kind: 'user_message', from: { kind: 'user' }, body: '帮我看看为什么构建缓存没命中', createdAt: now - 7100_000 });
  });

  const taskReplayId = opts.includeReviewReplay ? seedReviewReplayTask(harness, projectId, projectDir, now) : null;
  store.touchTask(taskUiId, now + 100);
  return { taskUiId, taskSoloId, taskReplayId, projectDir, leadId, ideaId, backendId, designerId, reviewerId, soloLeadId, regularApprovalId, hardGateApprovalId, staffingSeq, escalationSeq };
}

export function seedReviewReplayTask(harness: KernelTestHarness, projectId: ProjectId, projectDir: AbsPath, now = Date.now()): TaskId {
  const { store } = harness;
  const tid = asTaskId('task-review-replay');
  const [leadId, engId, revId] = ['seat-rr-lead', 'seat-rr-eng', 'seat-rr-reviewer'].map(asSeatId) as [SeatId, SeatId, SeatId];
  const t0 = now - 3600_000;

  store.tx(() => {
    store.insertTask({ id: tid, title: '修复权限白名单并走审查（回放场景）', projectId, projectDir, status: 'active', leadSeatId: leadId, createdAt: t0, updatedAt: now - 30_000 });
    store.updateTask(tid, { integrationBranch: 'swarm/rr/_integration', baseSha: '72ab19e' }, now - 30_000);
    store.insertSeat(makeSeat(tid, leadId, '主控', 'lead', { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'medium' }, 'auto_edit', 'write', t0, { responsibility: '主控 回放场景职位' }));
    store.insertSeat(makeSeat(tid, engId, 'kernel-eng', 'member', { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, 'auto_edit', 'write', t0, { responsibility: 'kernel-eng 回放场景职位' }));
    store.insertSeat(makeSeat(tid, revId, 'reviewer', 'member', { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, 'read_only', 'read', t0, { responsibility: 'reviewer 回放场景职位' }));

    const leadSnap = { handle: '主控', modelId: 'claude-opus-5-5', backend: 'claude-code' as const };
    const engSnap = { handle: 'kernel-eng', modelId: 'claude-opus-5-5', backend: 'claude-code' as const };
    const revSnap = { handle: 'reviewer', modelId: 'gpt-6.2-astra', backend: 'codex' as const };
    const longSpec = Array.from({ length: 12 }, (_, i) => `${i + 1}. 针对第 ${i + 1} 个子问题：先阅读现有实现与调用链，确认真实生效的代码路径，再按最小改动修复并补充单测；不要改动共享契约的既有字段，回报时附上复现步骤与验证命令输出。`).join('\n');
    const rrBlockers = (n: number): ReviewBlocker[] => Array.from({ length: n }, (_, i) => ({ file: 'packages/kernel/src/policy.ts', line: 40 + i * 7, why: `白名单匹配在第 ${i + 1} 种命令形态下被绕过`, repro: `执行 policy 单测第 ${i + 1} 组用例` }));

    let step = 0;
    const add = (kind: BoardEvent['kind'], from: BoardEvent['from'], body: string, extra: Partial<Pick<BoardEvent, 'to' | 'payload' | 'fromSnapshot'>> = {}) => {
      const evAt = t0 + ++step * 60_000;
      const ev = store.appendEvent({ taskId: tid, kind, from, body, fromSnapshot: extra.fromSnapshot ?? null, payload: extra.payload ?? null, createdAt: evAt });
      for (const sid of extra.to ?? []) { store.insertDelivery(tid, ev.seq, sid, 'handoff'); store.setDeliveryState(tid, sid, [ev.seq], 'consumed', evAt); }
    };

    const lead = { kind: 'seat', seatId: leadId } as const, eng = { kind: 'seat', seatId: engId } as const, rev = { kind: 'seat', seatId: revId } as const;
    add('user_message', { kind: 'user' }, '把权限白名单的问题修一下，需要的话分工协作');
    add('agent_message', lead, '', { fromSnapshot: leadSnap });
    add('agent_message', lead, '收到。我会让 @kernel-eng 负责内核侧修复，@reviewer 独立审查；有结论再向你汇报。', { fromSnapshot: leadSnap });
    add('handoff', lead, `[派活 -> @kernel-eng] 请负责权限白名单修复（packages/kernel）。\n${longSpec}`, { to: [engId], fromSnapshot: leadSnap });
    add('agent_message', eng, '', { fromSnapshot: engSnap });
    add('agent_message', eng, `我先梳理调用链，再动手。\n${longSpec}`, { fromSnapshot: engSnap });
    add('review_request', eng, '提交第 1 轮审查（assignment=asg_rr1, sha=a1b2c3d4e5f6）：修复白名单匹配并补单测', { to: [revId], fromSnapshot: engSnap, payload: { assignmentId: 'asg_rr1', round: 1, deliverySha: 'a1b2c3d4e5f6', diffStat: ' 3 files changed, 88 insertions(+), 12 deletions(-)' } });
    add('agent_message', rev, '我会复测第 1 轮提交，重点看白名单绕过。', { fromSnapshot: revSnap });
    add('review_verdict', rev, `第 1 轮审查结论：退回修改（有效阻断 4 条）\n${rrBlockers(4).map((b) => `- [BLOCKER] ${b.file}:${b.line} | ${b.why} | 复现: ${b.repro}`).join('\n')}`, { to: [engId], fromSnapshot: revSnap, payload: { assignmentId: 'asg_rr1', taskId: tid, checkerSeatId: revId, round: 1, reviewedSha: 'a1b2c3d4e5f6', verdict: 'changes_requested', blockers: rrBlockers(4), suggestions: [], createdAt: t0 } });
    add('agent_message', rev, `第 1 轮结论：退回，4 条阻断，均为白名单匹配绕过。\n${longSpec}`, { fromSnapshot: revSnap });
    add('review_request', eng, '提交第 2 轮审查（assignment=asg_rr1, sha=f6e5d4c3b2a1）：按阻断逐条修复', { to: [revId], fromSnapshot: engSnap, payload: { assignmentId: 'asg_rr1', round: 2, deliverySha: 'f6e5d4c3b2a1', diffStat: ' 2 files changed, 41 insertions(+), 9 deletions(-)' } });
    add('review_verdict', rev, '第 2 轮审查结论：全部通过（有效阻断 0 条）\n- [建议] 补一条大小写混合的用例', { to: [engId, leadId], fromSnapshot: revSnap, payload: { assignmentId: 'asg_rr1', taskId: tid, checkerSeatId: revId, round: 2, reviewedSha: 'f6e5d4c3b2a1', verdict: 'approve', blockers: [], suggestions: ['补一条大小写混合的用例'], createdAt: t0 } });
    add('agent_message', lead, '白名单修复已经过两轮独立审查并全部通过：第 1 轮退回 4 条阻断，第 2 轮零阻断。请确认是否合入。', { fromSnapshot: leadSnap });

    store.insertAssignment({ id: asAssignmentId('asg_rr1'), taskId: tid, seatId: engId, brief: '请负责权限白名单修复（packages/kernel）。', state: 'accepted', reviewRound: 2, checkerSeatIds: [revId], deliverySha: 'f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5', createdAt: t0 + 1000, updatedAt: now - 40 * 60_000 });
    store.insertAssignment({ id: asAssignmentId('asg_rr2'), taskId: tid, seatId: engId, brief: '补充白名单大小写用例', state: 'working', reviewRound: 0, checkerSeatIds: [revId], deliverySha: null, createdAt: t0 + 2000, updatedAt: now - 2 * 60_000 });
  });
  return tid;
}

export interface TempGitRepo {
  readonly repoDir: AbsPath; readonly baseSha: string;
  writeFile: (relPath: string, content: string) => void;
  commitFile: (relPath: string, content: string, message: string) => string;
  git: (...args: string[]) => string;
  cleanup: () => void;
}

export function createTempDir(prefix = 'swarmide-ui-ws-'): AbsPath {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  activeTempDirs.add(dir);
  return asAbsPath(dir);
}

export function createTempGitRepo(initialFiles: Record<string, string>, opts: { autoCleanup?: boolean } = {}): TempGitRepo {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-ui-git-'));
  if (opts.autoCleanup !== false) activeTempDirs.add(dir);
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/.test(k)));
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: dir, encoding: 'utf8',
    env: { ...cleanEnv, GIT_AUTHOR_NAME: 'SwarmIDE Test', GIT_AUTHOR_EMAIL: 'test@swarmide.local', GIT_COMMITTER_NAME: 'SwarmIDE Test', GIT_COMMITTER_EMAIL: 'test@swarmide.local' },
  }).trim();
  const writeFile = (relPath: string, content: string) => {
    const abs = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  };
  git('init', '-b', 'main');
  for (const [rel, body] of Object.entries(initialFiles)) writeFile(rel, body);
  git('add', '-A');
  git('commit', '-m', 'chore: initial commit');
  const baseSha = git('rev-parse', 'HEAD');
  return {
    repoDir: asAbsPath(dir), baseSha, writeFile, git,
    commitFile: (relPath, content, message) => { writeFile(relPath, content); git('add', relPath); git('commit', '-m', message); return git('rev-parse', 'HEAD'); },
    cleanup: () => { activeTempDirs.delete(dir); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}
