/**
 * Contract v5 fixtures for stage-4 desktop work (V1 timeline) before the stage-2 kernel lands.
 * Content is lifted from a real collaboration session (P0 refactor batch) so copy, lengths and ordering
 * are realistic. Every value is typed against `@swarmide/shared`, so contract drift breaks compilation here.
 */
import type {
  ApprovalId,
  ApprovalRequest,
  AssignmentId,
  AssignmentView,
  AttentionItem,
  BoardEvent,
  BoardSeq,
  EngineSessionId,
  ExperienceId,
  KernelTurnId,
  Links,
  Seat,
  SeatId,
  SeatRuntime,
  TaskId,
  TaskSnapshot,
  TurnSummary,
} from '@swarmide/shared';

const T0 = 1_796_560_000_000;
const at = (min: number) => T0 + min * 60_000;
const taskId = 'tsk_fixture_p0' as TaskId;
const seq = (n: number) => n as BoardSeq;
const sid = (h: string) => `seat_${h}` as SeatId;
const kt = (n: number) => `kt_fixture_${n}` as KernelTurnId;
const asg = (n: string) => `asg_${n}` as AssignmentId;
const noLinks: Links = {};

const LEAD = sid('lead');
const KDEV = sid('kdev');
const KREV = sid('krev');
const UCORE = sid('ucore');
const UREV = sid('urev');

function seat(
  id: SeatId,
  handle: string,
  role: Seat['role'],
  backend: Seat['model']['backend'],
  modelId: string,
  permission: Seat['permission'],
  runtime: SeatRuntime,
): Seat {
  const access = permission === 'read_only' ? 'read' : 'write';
  return {
    id,
    taskId,
    handle,
    role,
    roleCategory: role === 'lead' ? 'lead' : access === 'read' ? 'review' : 'impl',
    model: { backend, modelId, effort: 'high' },
    permission,
    access,
    lifecycle: 'active',
    runtime,
    charter: { responsibility: '', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
    checks: [],
    currentSessionId: null,
    worktree: null,
    lastReadSeq: null,
    statusReason: null,
    createdAt: at(0),
    dismissedAt: null,
  };
}

export const fixtureSeats: Seat[] = [
  seat(LEAD, '主控', 'lead', 'antigravity', 'gemini-4-neon', 'full_access', 'idle'),
  seat(KDEV, '内核开发', 'member', 'antigravity', 'gemini-4-neon', 'auto_edit', 'running'),
  seat(KREV, '内核审查', 'member', 'codex', 'gpt-6.2-sol', 'read_only', 'idle'),
  seat(UCORE, '界面核心', 'member', 'claude-code', 'claude-opus-5-5', 'auto_edit', 'idle'),
  seat(UREV, '界面审查', 'member', 'codex', 'gpt-6.2-sol', 'read_only', 'idle'),
];

const snap = (handle: string, modelId: string, backend: Seat['model']['backend']) => ({ handle, modelId, backend });
const base = (
  n: number,
  from: BoardEvent['from'],
  body: string,
  opts: Partial<Pick<BoardEvent, 'to' | 'refs' | 'kernelTurnId' | 'fromSnapshot'>> = {},
) => ({
  taskId,
  seq: seq(n),
  from,
  body,
  to: opts.to ?? [],
  refs: opts.refs ?? [],
  fromSnapshot: opts.fromSnapshot ?? null,
  kernelTurnId: opts.kernelTurnId ?? null,
  turnId: null,
  createdAt: at(n),
});
const lead = { kind: 'seat' as const, seatId: LEAD };
const leadSnap = snap('主控', 'gemini-4-neon', 'antigravity');

export const fixtureEvents: BoardEvent[] = [
  {
    ...base(193, { kind: 'user' }, '等K2完成后先把P0.5落地，重装后再进行后面的，省点额度'),
    kind: 'user_message',
    payload: { route: { mode: 'lead', mentions: [] } },
  },
  {
    ...base(255, lead, '**P0-K2 已合入集成分支**（`2c066081`，无冲突）。已重置四位成员会话，P0.5 与 P0-D2 并行推进，目录零重叠。', {
      kernelTurnId: kt(1),
      fromSnapshot: leadSnap,
    }),
    kind: 'agent_message',
    payload: {
      type: 'turn_message',
      segment: false,
      hasSteps: true,
      parts: [],
      flushedItemIds: [],
      triggerSeqs: [seq(193)],
      turnEnd: { stopReason: 'end_turn', durationMs: 148_000 },
    },
  },
  {
    ...base(256, lead, '[派活 -> @界面核心] P0-D2：桌面端接入 P0-K2 安全契约', {
      to: [UCORE],
      kernelTurnId: kt(1),
      fromSnapshot: leadSnap,
    }),
    kind: 'handoff',
    payload: {
      type: 'assign',
      assignmentId: asg('d2'),
      title: 'P0-D2：桌面端接入 P0-K2 安全契约',
      seatId: UCORE,
      checkerSeatIds: [UREV],
      worktreeSync: null,
      verificationAvailable: true,
      anchor: { assignment: asg('d2') },
      links: { turn: kt(1) },
      severity: 'info',
    },
  },
  {
    ...base(258, { kind: 'kernel' }, '已为 @界面核心 准备验证提交 51499517。'),
    kind: 'system',
    payload: {
      type: 'delivery_verification_started',
      assignmentId: asg('d2'),
      deliverySha: '51499517',
      previousDeliverySha: null,
      anchor: { assignment: asg('d2') },
      links: noLinks,
      severity: 'info',
    },
  },
  {
    ...base(282, { kind: 'seat', seatId: UREV }, '第 2 轮审查结论：全部通过（有效阻断 0 条）', {
      to: [UCORE, LEAD],
      fromSnapshot: snap('界面审查', 'gpt-6.2-sol', 'codex'),
    }),
    kind: 'review_verdict',
    payload: {
      type: 'review_verdict',
      assignmentId: asg('d2'),
      title: 'P0-D2：桌面端接入 P0-K2 安全契约',
      checkerSeatId: UREV,
      round: 2,
      reviewedSha: '58367700',
      verdict: 'approve',
      blockers: [],
      suggestions: [],
      anchor: { assignment: asg('d2') },
      links: noLinks,
      severity: 'info',
    },
  },
  {
    ...base(285, lead, '已验收并合入 **P0-D2**（`4559343c`，无冲突）。等 P0.5 审完一并合入，再跑全仓集成校验。', {
      kernelTurnId: kt(2),
      fromSnapshot: leadSnap,
    }),
    kind: 'agent_message',
    payload: {
      type: 'turn_message',
      segment: false,
      hasSteps: true,
      parts: [],
      flushedItemIds: [],
      triggerSeqs: [seq(282)],
      turnEnd: { stopReason: 'end_turn', durationMs: 26_000 },
    },
  },
  {
    ...base(301, { kind: 'kernel' }, '已为 @内核审查 主动召回 3 条工作区经验'),
    kind: 'system',
    payload: {
      type: 'experience_recalled',
      projectDir: '/Users/dev/swarmIDE',
      seatId: KREV,
      seatHandle: '内核审查',
      turnId: null,
      entries: [
        {
          id: 'exp_1' as ExperienceId,
          scope: 'shared',
          seatHandle: null,
          category: 'pitfall',
          title: 'Electron 45 的 utilityProcess.kill 会截断异步关停',
          matchedBy: 'fts',
        },
      ],
      anchor: { turn: kt(3) },
      links: { seat: KREV },
      severity: 'info',
    },
  },
];

export const fixtureTurnSummaries: TurnSummary[] = [
  {
    taskId,
    kernelTurnId: kt(1),
    nativeTurnId: null,
    seatId: LEAD,
    startedAt: at(250),
    endedAt: at(255),
    durationMs: 148_000,
    stopReason: 'end_turn',
    thoughtMs: 24_000,
    tools: { read: 3, execute: 2, mcp: 1 },
    failedTools: 0,
    files: { status: 'unavailable', reason: 'user_workdir' },
    recalledExperienceIds: ['exp_1' as ExperienceId, 'exp_2' as ExperienceId, 'exp_3' as ExperienceId],
    recordedExperienceIds: [],
    autoApprovals: 4,
    triggerSeqs: [seq(193)],
    answerSeq: seq(255),
    updatedAt: at(255),
  },
  {
    taskId,
    kernelTurnId: kt(3),
    nativeTurnId: null,
    seatId: KDEV,
    startedAt: at(296),
    endedAt: at(302),
    durationMs: 415_000,
    stopReason: 'end_turn',
    thoughtMs: 61_000,
    tools: { read: 9, edit: 5, execute: 4 },
    failedTools: 1,
    files: {
      status: 'observed',
      items: [
        { path: 'packages/kernel/src/orchestrator/assignment-flow.ts', additions: 58, deletions: 31 },
        { path: 'packages/kernel/src/mcp/tools.ts', additions: 41, deletions: 12 },
        { path: 'packages/kernel/test/dispute-arbitration.test.ts', additions: 64, deletions: 0, untracked: true },
      ],
    },
    recalledExperienceIds: [],
    recordedExperienceIds: [],
    autoApprovals: 7,
    triggerSeqs: [seq(295)],
    answerSeq: seq(302),
    updatedAt: at(302),
  },
];

export const fixtureAssignments: AssignmentView[] = [
  {
    taskId,
    id: asg('d2'),
    title: 'P0-D2：桌面端接入 P0-K2 安全契约',
    authorSeatId: UCORE,
    checkerSeatIds: [UREV],
    state: 'accepted',
    reviewRound: 2,
    handoffSeq: seq(256),
    totalBlockers: 4,
    createdAt: at(256),
    updatedAt: at(282),
    rounds: [
      {
        round: 1,
        requestSeq: seq(260),
        deliverySha: '51499517',
        verdict: 'changes_requested',
        verdictSeq: seq(268),
        blockers: 4,
        earlierBlockers: 0,
        suggestions: 0,
        at: at(268),
      },
      {
        round: 2,
        requestSeq: seq(275),
        deliverySha: '58367700',
        verdict: 'approve',
        verdictSeq: seq(282),
        blockers: 0,
        earlierBlockers: 4,
        suggestions: 0,
        at: at(282),
      },
    ],
  },
  {
    taskId,
    id: asg('p05'),
    title: 'P0.5：Agent 通信与 MCP 上下文瘦身',
    authorSeatId: KDEV,
    checkerSeatIds: [KREV],
    state: 'in_review',
    reviewRound: 2,
    handoffSeq: seq(254),
    totalBlockers: 4,
    createdAt: at(254),
    updatedAt: at(300),
    rounds: [
      {
        round: 1,
        requestSeq: seq(288),
        deliverySha: '017afe08',
        verdict: 'changes_requested',
        verdictSeq: seq(295),
        blockers: 4,
        earlierBlockers: 0,
        suggestions: 3,
        at: at(295),
      },
      {
        round: 2,
        requestSeq: seq(300),
        deliverySha: 'eaf713f9',
        verdict: null,
        verdictSeq: null,
        blockers: 0,
        earlierBlockers: 4,
        suggestions: 0,
        at: at(300),
      },
    ],
  },
];

const approval: ApprovalRequest = {
  id: 'apr_fixture' as ApprovalId,
  taskId,
  seatId: LEAD,
  sessionId: 'ses_fixture' as EngineSessionId,
  backend: 'antigravity',
  nativeRequestId: 'native-1',
  kind: 'command',
  title: '允许我连接 GitHub 核实本机上传凭证是否有效吗？',
  command: "/bin/zsh -lc 'gh api user --jq .login'",
  paths: [],
  cwd: '/Users/dev/swarmIDE',
  rawInput: null,
  hardGate: false,
  state: 'pending',
  decidedBy: null,
  createdAt: at(303),
  decidedAt: null,
  networkEgress: true,
};

const fixtureAttention: AttentionItem[] = [
  {
    source: 'approval',
    id: approval.id,
    status: 'pending',
    detail: approval,
    taskId,
    lane: 'decision',
    owner: 'user',
    title: '主控请求运行命令',
    summary: '核实本机 GitHub 凭证是否有效',
    actor: LEAD,
    createdAt: at(303),
    updatedAt: at(303),
    countsAsTodo: true,
  },
];

export const fixtureSnapshot: TaskSnapshot = {
  task: {
    id: taskId,
    title: 'Architecture Refactoring And Optimization',
    projectId: null,
    projectDir: '/Users/dev/swarmIDE',
    status: 'active',
    contract: null,
    integrationBranch: 'swarm/fixture/_integration',
    baseSha: null,
    leadSeatId: LEAD,
    createdAt: at(0),
    updatedAt: at(303),
  },
  seats: fixtureSeats,
  sessions: [],
  worktrees: [],
  headSeq: seq(303),
  asOfEventSeq: 303,
  activeTurns: [],
  queue: [],
  attention: fixtureAttention,
  assignments: fixtureAssignments,
  turnSummaries: fixtureTurnSummaries,
  seatPlans: [],
  seatSessionHints: {},
  idleRosterSeatIds: [],
  activity: { state: 'idle', waitingFor: [], background: {}, compacting: {}, openAssignments: 0, leadStopReason: null },
};
