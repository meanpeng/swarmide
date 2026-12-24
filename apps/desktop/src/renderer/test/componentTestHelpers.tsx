import { boardFeedEvent, type StoredTurnMessage } from '../../../../../packages/kernel/src/util/turn-message';
import { turnSteps } from '../../../../../packages/kernel/src/orchestrator/turns/turn-summaries';
import type {
  AbsPath,
  ApprovalId,
  ApprovalRequest,
  AttentionItem,
  BoardEvent,
  BoardRecord,
  BoardSeq,
  CommandName,
  CommandParams,
  CommandResult,
  GateView,
  KernelClient,
  ModelRef,
  RpcFrame,
  Seat,
  SeatCharter,
  SeatId,
  StaffingRow,
  TaskId,
  TaskSummary,
  TurnId,
  TurnItemEvent,
  TurnStep,
} from '@swarmide/shared';
import type { ReactNode } from 'react';
import { expect } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RpcDispatcher } from '../../../../../packages/kernel/src/rpc/dispatcher';
import { makeEnv } from '../../../../../packages/kernel/test/helpers/flow';
import type { SwarmDesktopApi } from '../../shared/desktopApi';
import { App } from '../App';
import { TooltipProvider } from '../components/ui';
import { MessagePortKernelClient } from '../kernel/messagePortClient';
import { SwarmProvider, useSwarm } from '../store/SwarmContext';
import {
  createKernelTestHarness,
  createTempDir,
  seedStandardWorkspace,
  wrapKernelClient,
  type KernelTestHarness,
} from './kernelTestHarness';

export function attentionFixture(view: GateView): Extract<AttentionItem, { source: 'gate' }> {
  return {
    source: 'gate',
    id: view.seq,
    taskId: view.taskId,
    owner: view.owner,
    lane: view.lane,
    status: view.status,
    title: view.title,
    summary: view.title,
    actor: view.from?.kind === 'seat' ? view.from.seatId : 'kernel',
    detail: view.payload as Extract<AttentionItem, { source: 'gate' }>['detail'],
    fromSnapshot: view.fromSnapshot,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    countsAsTodo: view.lane === 'decision' && view.status === 'pending',
  };
}

export type ToolStep = Extract<TurnStep, { kind: 'tool' }>;
const DEFAULT_DEV_MODEL: ModelRef = { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' };

export function createDeferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export const makeCharter = (responsibility = '', overrides: Partial<SeatCharter> = {}): SeatCharter => ({
  responsibility,
  deliverables: [],
  ownedPaths: [],
  forbidden: [],
  autoApproveCommands: [],
  ...overrides,
});

export const makeStaffingRow = (handle: string, overrides: Partial<StaffingRow> = {}): StaffingRow => ({
  handle,
  charter: makeCharter(`${handle}职责`),
  model: DEFAULT_DEV_MODEL,
  access: 'read',
  checks: [],
  ...overrides,
});

export const makeSeat = (overrides: Partial<Seat> = {}): Seat => {
  const role = overrides.role ?? 'member';
  const access = overrides.access ?? 'write';
  return {
    id: 'seat-worker-1' as SeatId,
    taskId: 'task-1' as TaskId,
    handle: 'ui-eng',
    role,
    roleCategory: role === 'lead' ? 'lead' : access === 'read' ? 'review' : 'impl',
    charter: makeCharter('负责前端页面', { ownedPaths: ['apps/desktop/'] }),
    model: { backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' },
    permission: 'auto_edit',
    access,
    lifecycle: 'active',
    runtime: 'idle',
    checks: [],
    currentSessionId: null,
    worktree: null,
    lastReadSeq: null,
    statusReason: null,
    createdAt: 1000,
    dismissedAt: null,
    ...overrides,
  };
};

/** Test fixture: a wire event built from loose fields, as if the kernel's board feed had produced it. */
export function makeBoardEvent(partial: Omit<Partial<BoardRecord>, 'seq'> & { seq?: number; kind: BoardRecord['kind'] }): BoardEvent {
  const { seq = 1, ...rest } = partial;
  return {
    taskId: 't' as TaskId,
    seq: seq as BoardSeq,
    from: { kind: 'kernel' },
    to: [],
    body: '',
    refs: [],
    fromSnapshot: null,
    payload: null,
    turnId: null,
    kernelTurnId: null,
    createdAt: seq * 1000,
    ...rest,
  } as BoardEvent;
}

export function makeTurnFeedFixtures() {
  const events = new Map<string, BoardRecord>();
  const event = (raw: BoardRecord): BoardEvent => {
    const payload = raw.payload as StoredTurnMessage | null;
    if (!payload?.steps) return raw as BoardEvent;
    const kernelTurnId = raw.kernelTurnId ?? `kt_${raw.turnId ?? raw.seq}`;
    const text = payload.steps.flatMap((step) => (step.kind === 'text' ? [step.text] : [])).join('\n\n');
    const stored = { ...raw, kernelTurnId, body: text || raw.body };
    events.set(`${raw.taskId}:${kernelTurnId}:${raw.seq}`, stored);
    return boardFeedEvent(stored);
  };
  const steps = (params: CommandParams<'turn/steps'>) => ({
    steps: turnSteps(
      [...events.values()]
        .filter((event) => event.taskId === params.taskId && event.kernelTurnId === params.kernelTurnId)
        .sort((a, b) => a.seq - b.seq),
    ),
  });
  return { event, steps };
}

export function textTurnDelta(taskId: TaskId, seatId: SeatId, delta: string, at: number, turnId: TurnId | null = null): TurnItemEvent {
  const kernelTurnId = `kt_${turnId ?? seatId}`;
  return { taskId, seatId, turnId, kernelTurnId, itemId: `${kernelTurnId}:1`, itemKind: 'text', phase: 'delta', delta, at };
}

export const makeApprovalRequest = (id: string, overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  id: id as ApprovalId,
  taskId: 'task-ui-polish' as TaskId,
  seatId: 'seat-t1-backend' as SeatId,
  sessionId: 'sess' as ApprovalRequest['sessionId'],
  backend: 'claude-code',
  nativeRequestId: id,
  kind: 'command',
  title: `Bash: ${id}`,
  command: `make ${id}`,
  paths: [],
  cwd: '/wt' as AbsPath,
  rawInput: { command: `make ${id}` },
  hardGate: false,
  state: 'pending',
  decidedBy: null,
  decidedAt: null,
  createdAt: 1,
  sessionPattern: `make ${id} *`,
  sessionDisabledReason: null,
  ...overrides,
});

export const makeTaskSummary = (id: string, overrides: Partial<TaskSummary> = {}): TaskSummary =>
  ({
    id: id as TaskId,
    title: id,
    projectDir: '/tmp/demo-repo' as AbsPath,
    status: 'active',
    updatedAt: 100,
    memberHandles: [],
    avatarSlots: {},
    anyRunning: false,
    todoCount: 0,
    failedSeatCount: 0,
    activityState: 'idle',
    backgroundTaskCount: 0,
    lastResultAt: null,
    ...overrides,
  }) as TaskSummary;

export const makeToolStep = (over: Partial<ToolStep> = {}): ToolStep => ({
  kind: 'tool',
  toolCallId: 'tc-1',
  name: 'shell',
  toolKind: 'execute',
  title: 'shell',
  status: 'completed',
  ...over,
});

export const renderWithSwarm = (client: KernelClient, ui: ReactNode) =>
  render(
    <TooltipProvider delayDuration={0}>
      <SwarmProvider injectedClient={client}>{ui}</SwarmProvider>
    </TooltipProvider>,
  );

async function renderApp(client: KernelClient, heading = '打开预览，我要调UI') {
  const view = render(<App injectedClient={client} />);
  await screen.findByRole('heading', { name: heading });
  return view;
}

export async function bootStandardApp(
  opts: {
    withoutPendingItems?: boolean;
    projectDir?: AbsPath;
    heading?: string | null;
    onSeed?: (ctx: { h: KernelTestHarness; seed: Awaited<ReturnType<typeof seedStandardWorkspace>> }) => void;
    overrideCall?: <M extends CommandName>(
      method: M,
      params: CommandParams<M>,
      fallback: () => Promise<CommandResult<M>>,
      ctx: { h: KernelTestHarness; seed: Awaited<ReturnType<typeof seedStandardWorkspace>> },
    ) => Promise<CommandResult<M>>;
  } = {},
) {
  const h = createKernelTestHarness();
  const seed = await seedStandardWorkspace(h, { withoutPendingItems: opts.withoutPendingItems, projectDir: opts.projectDir });
  opts.onSeed?.({ h, seed });
  const { client, calls, emit } = wrapKernelClient(
    h.client,
    opts.overrideCall ? (m, p, fb) => opts.overrideCall!(m, p, fb, { h, seed }) : undefined,
  );
  const user = userEvent.setup();
  const view =
    opts.heading === null ? render(<App injectedClient={client} />) : await renderApp(client, opts.heading ?? '打开预览，我要调UI');
  return { h, seed, client, calls, emit, user, ...view };
}

export const scopeIds = (root: HTMLElement) => ({
  get: (id: string) => within(root).getByTestId(id),
  find: (id: string) => within(root).findByTestId(id),
  query: (id: string) => within(root).queryByTestId(id),
});

export function interceptClient(
  base: KernelClient,
  overrides: Partial<{
    [K in CommandName]: (params: CommandParams<K>, next: () => Promise<CommandResult<K>>) => Promise<CommandResult<K>>;
  }>,
): KernelClient {
  return {
    call<K extends CommandName>(method: K, params: CommandParams<K>): Promise<CommandResult<K>> {
      const fn = overrides[method] as
        | ((p: CommandParams<K>, next: () => Promise<CommandResult<K>>) => Promise<CommandResult<K>>)
        | undefined;
      return fn ? fn(params, () => base.call(method, params)) : base.call(method, params);
    },
    on: base.on.bind(base),
  };
}

export function gatedClient(
  h: KernelTestHarness,
  shouldGate: (method: CommandName, params: unknown, nth: number) => { replace?: unknown } | null,
) {
  const counts = new Map<string, number>();
  const gates: { release: () => void }[] = [];
  const wrapped = wrapKernelClient(h.client, async (method, params, fallback) => {
    const key = `${method}:${JSON.stringify(params)}`;
    const nth = (counts.get(key) ?? 0) + 1;
    counts.set(key, nth);
    const g = shouldGate(method, params, nth);
    if (!g) return fallback();
    const real = await fallback();
    await new Promise<void>((resolve) => gates.push({ release: resolve }));
    return (g.replace ?? real) as never;
  });
  return {
    client: wrapped.client,
    releaseAll: () =>
      act(() => {
        gates.splice(0).forEach((x) => x.release());
      }),
    pending: () => gates.length,
  };
}

export function connectRealKernel() {
  const env = makeEnv();
  const frames: RpcFrame[] = [];
  let receive: (frame: RpcFrame) => void = () => {};
  const rpc = new RpcDispatcher(env.orch);
  const connection = rpc.attach((frame) => receive(structuredClone(frame)));
  const desktopApi = {
    onKernelFrame(listener) {
      receive = listener;
      return () => {
        receive = () => {};
      };
    },
    sendKernelFrame(frame) {
      frames.push(frame);
      void connection.handleFrame(structuredClone(frame));
    },
  } satisfies Pick<SwarmDesktopApi, 'onKernelFrame' | 'sendKernelFrame'>;
  const client = new MessagePortKernelClient({ desktopApi: desktopApi as SwarmDesktopApi });
  const requests = (method: string) => frames.filter((f) => f.kind === 'req' && f.method === method);
  const dispose = async () => {
    client.dispose();
    connection.detach();
    await env.cleanup();
  };
  return { env, client, frames, requests, dispose };
}

export function OpenDrawerHelper({ handle }: { handle: string }) {
  const { snapshot, setDrawerSeatId } = useSwarm();
  const seat = snapshot?.seats.find((s) => s.handle === handle);
  return (
    <button type="button" data-testid="open-drawer-helper" disabled={!seat} onClick={() => seat && setDrawerSeatId(seat.id)}>
      open-{handle}
    </button>
  );
}

export function OpenSearchHelper() {
  const { setSearchOpen } = useSwarm();
  return (
    <button type="button" data-testid="open-search-helper" onClick={() => setSearchOpen(true)}>
      open-search
    </button>
  );
}

export function SelectTaskButtons() {
  const { tasks, selectTask } = useSwarm();
  return (
    <>
      {tasks.map((t) => (
        <button key={t.id} type="button" data-testid={`select-task-${t.id}`} onClick={() => void selectTask(t.id)}>
          {t.title}
        </button>
      ))}
    </>
  );
}

export async function openSeatDrawer(user: ReturnType<typeof userEvent.setup>) {
  const btn = await screen.findByTestId('open-drawer-helper');
  await waitFor(() => expect(btn).toBeEnabled());
  await user.click(btn);
  return screen.findByTestId('seat-drawer');
}

/** 成员 page → 「工作区经验 ›」 sub-view. */
export async function openWorkspaceExpTab(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByTestId('roles-open-experience'));
  return screen.findByTestId('workspace-experience-tab');
}

export async function openRightPanel(user: ReturnType<typeof userEvent.setup>) {
  const panelBtn = await screen.findByRole('button', { name: /右侧栏/ });
  if (panelBtn.getAttribute('aria-label') === '展开右侧栏') await user.click(panelBtn);
}

export async function setupExpTask(title: string, projectDir: AbsPath | null = createTempDir('swarmide-exp-')) {
  const h = createKernelTestHarness();
  const created = await h.orch.createTask({
    title,
    projectDir,
    lead: { backend: 'claude-code', modelId: 'claude-sonnet-4-6', effort: null },
    permission: 'auto_edit',
  });
  const leadSeat = created.seats.find((s) => s.id === created.task.leadSeatId)!;
  return { h, repoDir: projectDir, created, leadSeat };
}
