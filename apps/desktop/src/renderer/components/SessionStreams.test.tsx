import { deriveCandidatesFromSeats } from '@swarmide/shared';
import React from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type {
  CommandParams,
  CommandResult,
  EngineSession,
  EngineSessionId,
  RpcFrame,
  SeatId,
  TaskId,
  TaskSnapshot,
  TurnId,
  TurnStep,
} from '@swarmide/shared';
import type { DesktopRuntimeInfo, SwarmDesktopApi } from '@shared-desktop/desktopApi';
import { App } from '../App';
import * as SwarmContextMod from '../store/SwarmContext';
import * as StreamStateMod from '../store/streamState';
import * as TaskStateMod from '../store/taskState';
import { createKernelTestHarness, createTempDir, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import {
  bootStandardApp,
  createDeferred,
  makeApprovalRequest,
  makeBoardEvent,
  textTurnDelta,
  makeSeat,
} from '../test/componentTestHelpers';

const UI_TASK = 'task-ui-polish' as TaskId;
const SOLO_TASK = 'task-solo-cache' as TaskId;

describe('Session streams, queue E2E, snapshot replay, task isolation & lifecycle cleanup', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('SwarmContext preserves state & stream re-exports with exact pure behavior', () => {
    for (const [a, b] of [
      [SwarmContextMod.applyNormEvent, StreamStateMod.applyNormEvent],
      [SwarmContextMod.applyBoardTurnMessage, StreamStateMod.applyBoardTurnMessage],
      [SwarmContextMod.replayTaskStreamsFromSnapshot, StreamStateMod.replayTaskStreamsFromSnapshot],
      [SwarmContextMod.mergeBoardEvents, TaskStateMod.mergeBoardEvents],
      [SwarmContextMod.upsertSeat, TaskStateMod.upsertSeat],
      [SwarmContextMod.applyApprovalToPending, TaskStateMod.applyApprovalToPending],
    ] as const)
      expect(a).toBe(b);

    const taskId = 'task-split' as TaskId;
    const lead = makeSeat({ id: 's-lead' as SeatId, taskId, role: 'lead', handle: '主控' });
    const member = makeSeat({ id: 's-mem' as SeatId, taskId, role: 'member', handle: '后端' });
    const dismissed = makeSeat({ id: 's-old' as SeatId, taskId, lifecycle: 'dismissed', handle: '旧岗' });

    const seats = TaskStateMod.upsertSeat(TaskStateMod.upsertSeat([lead], member), { ...member, runtime: 'running' });
    expect(seats).toHaveLength(2);
    expect(seats[1]?.runtime).toBe('running');
    expect(deriveCandidatesFromSeats(taskId, [lead, member, dismissed]).map((c) => c.handle)).toEqual(['后端']);

    const sessionA: EngineSession = {
      id: 'sess-1' as EngineSessionId,
      taskId,
      seatId: member.id,
      backend: 'antigravity',
      nativeId: 'n1',
      model: member.model,
      cwd: '/tmp' as never,
      state: 'ready',
      successionReason: null,
      previousSessionId: null,
      context: null,
      rate: null,
      pid: null,
      createdAt: 100,
      closedAt: null,
    };
    expect(TaskStateMod.upsertSession([sessionA], { ...sessionA, state: 'closed' })[0]?.state).toBe('closed');

    const ap = makeApprovalRequest('ap-1', {
      taskId,
      seatId: member.id,
      sessionId: sessionA.id,
      backend: 'antigravity',
      nativeRequestId: 'nr-1',
      title: 'Run test',
      command: 'npm test',
      cwd: '/tmp' as never,
      rawInput: {},
      createdAt: 100,
      sessionPattern: undefined,
      sessionDisabledReason: undefined,
    });
    expect(
      TaskStateMod.applyApprovalToPending(TaskStateMod.applyApprovalToPending([], ap), { ...ap, state: 'approved', decidedBy: 'user' }),
    ).toHaveLength(0);

    const turnId = 't1' as TurnId;
    let streams = StreamStateMod.applyNormEvent({}, taskId, member.id, {
      type: 'turn_started',
      backend: 'antigravity',
      sessionId: sessionA.id,
      turnId,
      at: 1000,
    });
    streams = StreamStateMod.applyTurnItemEvent(streams, textTurnDelta(taskId, member.id, 'Hello', 1050, turnId));
    expect(streams[member.id]?.text).toBe('Hello');
    streams = StreamStateMod.applyNormEvent(streams, taskId, member.id, {
      type: 'turn_end',
      backend: 'antigravity',
      sessionId: sessionA.id,
      turnId,
      stopReason: 'end_turn',
      totals: null,
      durationMs: 100,
      at: 1100,
    });
    expect(streams[member.id]?.text).toBe('Hello');
    streams = StreamStateMod.applyBoardTurnMessage(
      streams,
      makeBoardEvent({
        kind: 'agent_message',
        taskId,
        from: { kind: 'seat', seatId: member.id },
        turnId,
        payload: { turnEnd: { stopReason: 'end_turn', durationMs: 100 } },
      }),
    );
    expect(streams[member.id]).toBeUndefined();
  });

  it('Queue E2E: explicit queue, snapshot restore, edit, send now, and remove across engines', async () => {
    const rpcLog: { method: string; params: unknown }[] = [];
    const { h, seed, user } = await bootStandardApp({
      withoutPendingItems: true,
      overrideCall: async (m, p, fb) => {
        rpcLog.push({ method: m as string, params: p });
        return fb();
      },
    });
    await h.startRunningTurn(seed.taskUiId, seed.leadId, '主理运行中');
    await h.startRunningTurn(seed.taskUiId, seed.ideaId, '点子王运行中');

    const countUserMsgs = async () =>
      (await h.client.call('board/page', { taskId: UI_TASK, limit: 200 })).filter((e) => e.kind === 'user_message').length;
    const initialUserMsgs = await countUserMsgs();
    const firstQueueId = () =>
      screen
        .getByTestId('composer-queue-bar')
        .querySelector('li[data-testid^="queue-item-"]')!
        .getAttribute('data-testid')!
        .replace('queue-item-', '');

    await user.click(await screen.findByTestId('composer-editor'));
    await user.keyboard('显式排队任务一');
    await user.click(await screen.findByTestId('followup-mode-toggle'));
    expect(screen.getByTestId('steer-mode-badge')).toHaveTextContent('已选排队');
    await user.click(screen.getByTestId('composer-send-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('composer-queue-bar')).toHaveTextContent('显式排队任务一');
      expect(screen.getByTestId('queue-count-badge')).toHaveTextContent('1');
    });
    expect((rpcLog.find((r) => r.method === 'composer/send')!.params as { followUpMode?: string }).followUpMode).toBe('queue');
    expect(await countUserMsgs()).toBe(initialUserMsgs);

    await user.click(screen.getByTestId('sidebar-task-task-solo-cache'));
    await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
    expect(screen.queryByTestId('composer-queue-bar')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('sidebar-task-task-ui-polish'));
    await waitFor(() => expect(screen.getByTestId('composer-queue-bar')).toHaveTextContent('显式排队任务一'));

    const qId1 = firstQueueId();
    await user.click(screen.getByTestId(`queue-edit-btn-${qId1}`));
    const editInput = screen.getByTestId(`queue-edit-input-${qId1}`);
    await user.clear(editInput);
    await user.type(editInput, '显式排队任务一（已修改）');
    await user.click(screen.getByTestId(`queue-save-btn-${qId1}`));
    await waitFor(() => expect(screen.getByTestId('composer-queue-bar')).toHaveTextContent('显式排队任务一（已修改）'));
    expect(rpcLog.some((r) => r.method === 'queue/update')).toBe(true);

    const sendsBefore = rpcLog.filter((r) => r.method === 'composer/send').length;
    await user.click(screen.getByTestId(`queue-send-now-btn-${qId1}`));
    await waitFor(() => {
      expect(screen.queryByTestId('composer-queue-bar')).not.toBeInTheDocument();
      expect(screen.getByText('显式排队任务一（已修改）')).toBeInTheDocument();
      expect(screen.getByTestId('steer-message-tag')).toHaveTextContent('中途插话');
    });
    expect(rpcLog.filter((r) => r.method === 'composer/send')).toHaveLength(sendsBefore);

    await user.click(within(document.querySelectorAll('aside')[1]!).getByText('点子王'));
    await waitFor(() => expect(screen.getByTestId('focus-seat-header')).toHaveTextContent('@点子王 的会话'));
    await user.click(screen.getByTestId('composer-editor'));
    await user.keyboard('给点子王的插话');
    expect(screen.getByTestId('steer-mode-badge')).toHaveTextContent('直接插话');
    await user.click(screen.getByTestId('composer-send-btn'));
    await waitFor(() => expect(h.agy.steered.some(({ input }) => input.text.includes('给点子王的插话'))).toBe(true));
    expect(h.agy.interrupts).toHaveLength(0);

    await user.click(screen.getByTestId('composer-editor'));
    await user.keyboard('给点子王的排队消息');
    await user.click(screen.getByTestId('followup-mode-toggle'));
    await user.click(screen.getByTestId('composer-send-btn'));
    await waitFor(() => expect(screen.getByTestId('composer-queue-bar')).toHaveTextContent('给点子王的排队消息'));
    await user.click(screen.getByTestId(`queue-delete-btn-${firstQueueId()}`));
    await waitFor(() => expect(screen.queryByTestId('composer-queue-bar')).not.toBeInTheDocument());
    expect(rpcLog.some((r) => r.method === 'queue/remove')).toBe(true);
  });

  it('Delayed task/get replays finalized messages, newer turn items and segment flushes after the snapshot', async () => {
    let delayedGet: ReturnType<typeof createDeferred<CommandResult<'task/get'>>> | null = null;
    let interceptB = false;
    const { h, emit, user } = await bootStandardApp({
      withoutPendingItems: true,
      overrideCall: async (m, p, fb) => {
        if (m === 'task/get' && interceptB && (p as CommandParams<'task/get'>).taskId === SOLO_TASK) {
          delayedGet = createDeferred<CommandResult<'task/get'>>();
          return (await delayedGet.promise) as CommandResult<typeof m>;
        }
        return fb();
      },
    });

    interceptB = true;
    const baseB = await h.client.call('task/get', { taskId: SOLO_TASK });
    const leadB = baseB.task.leadSeatId;
    const switchToB = async () => {
      delayedGet = null;
      await user.click(screen.getByTestId('sidebar-task-task-solo-cache'));
      await waitFor(() => expect(delayedGet).not.toBeNull());
    };
    const backToUi = async () => {
      await user.click(screen.getByTestId('sidebar-task-task-ui-polish'));
      await screen.findByRole('heading', { name: '打开预览，我要调UI' });
    };
    const resolveTurn = async (asOfEventSeq: number, turnId: string, steps: TurnStep[], startedAt: number, updatedAt: number) => {
      await act(async () => {
        delayedGet!.resolve({
          ...baseB,
          asOfEventSeq,
          activeTurns: [
            {
              kernelTurnId: `kt-${turnId}`,
              taskId: SOLO_TASK,
              seatId: leadB,
              backend: 'claude-code',
              sessionId: null,
              turnId: turnId as TurnId,
              deliveredSeqs: [],
              steps,
              startedAt,
              updatedAt,
            },
          ],
        } as TaskSnapshot);
      });
    };

    // A) A finalized board message newer than the snapshot prevents ghost turn resurrection
    await switchToB();
    emit(
      'board/appended',
      {
        event: makeBoardEvent({
          taskId: SOLO_TASK,
          from: { kind: 'seat', seatId: leadB },
          seq: 87,
          kind: 'agent_message',
          turnId: 't1' as TurnId,
          kernelTurnId: 'kt-t1',
          payload: { type: 'turn_message', turnEnd: { stopReason: 'end_turn', durationMs: 800 } },
        }),
      },
      105,
    );
    await resolveTurn(100, 't1', [{ kind: 'text', itemId: 'kt-t1:1', text: '幽灵回合T1' }], 1000, 1500);
    await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
    expect(screen.queryByText('幽灵回合T1')).not.toBeInTheDocument();

    // B) <= asOfEventSeq dropped, > asOfEventSeq replayed
    await backToUi();
    await switchToB();
    emit(
      'turn/item',
      {
        taskId: SOLO_TASK,
        seatId: leadB,
        kernelTurnId: 'kt-t2',
        turnId: 't2' as TurnId,
        itemId: 'kt-t2:2',
        itemKind: 'text',
        phase: 'delta',
        delta: 'STALE_DUPE',
        at: 3050,
      },
      199,
    );
    emit(
      'turn/item',
      {
        taskId: SOLO_TASK,
        seatId: leadB,
        kernelTurnId: 'kt-t2',
        turnId: 't2' as TurnId,
        itemId: 'kt-t2:2',
        itemKind: 'text',
        phase: 'delta',
        delta: ' after',
        at: 3200,
      },
      201,
    );
    await resolveTurn(
      200,
      't2',
      [
        {
          kind: 'tool',
          itemId: 'kt-t2:1',
          toolCallId: 'tc-r',
          name: 'read_file',
          toolKind: 'read',
          title: 'read_file',
          input: { Path: '/repo/src/cache.ts' },
          output: 'ok',
          status: 'completed',
          startedAt: 2000,
          endedAt: 2650,
        },
        { kind: 'text', itemId: 'kt-t2:2', text: 'before' },
      ],
      2000,
      3100,
    );
    await waitFor(() => {
      const live = screen.getByTestId(`live-stream-${leadB}`);
      expect(live).toHaveTextContent('before after');
      expect(live).not.toHaveTextContent('STALE_DUPE');
    });
    await user.click(within(screen.getByTestId(`live-stream-${leadB}`)).getByTestId('turn-process-toggle'));
    expect(screen.getByTestId(`live-stream-${leadB}`)).toHaveTextContent('650ms');

    // C) segment flush strips flushed text by flushedItemIds while keeping open tool and post-segment tail
    await backToUi();
    await switchToB();
    emit(
      'board/appended',
      {
        event: makeBoardEvent({
          taskId: SOLO_TASK,
          seq: 88,
          kind: 'agent_message',
          from: { kind: 'seat', seatId: leadB },
          body: 'flushed-prefix',
          fromSnapshot: { handle: '主理', modelId: 'opus', backend: 'claude-code' },
          payload: { type: 'turn_message', segment: true, flushedItemIds: ['kt-t3:2'], hasSteps: true },
          kernelTurnId: 'kt-t3',
          turnId: 't3' as TurnId,
          createdAt: 4100,
        }),
      },
      301,
    );
    emit(
      'turn/item',
      {
        taskId: SOLO_TASK,
        seatId: leadB,
        kernelTurnId: 'kt-t3',
        turnId: 't3' as TurnId,
        itemId: 'kt-t3:3',
        itemKind: 'text',
        phase: 'started',
        step: { kind: 'text', itemId: 'kt-t3:3', text: '', startedAt: 4200 },
        at: 4200,
      },
      302,
    );
    emit(
      'turn/item',
      {
        taskId: SOLO_TASK,
        seatId: leadB,
        kernelTurnId: 'kt-t3',
        turnId: 't3' as TurnId,
        itemId: 'kt-t3:3',
        itemKind: 'text',
        phase: 'delta',
        delta: 'post-segment-tail',
        at: 4200,
      },
      303,
    );
    await resolveTurn(
      300,
      't3',
      [
        {
          kind: 'tool',
          itemId: 'kt-t3:1',
          toolCallId: 'tc-o',
          name: 'read_file',
          toolKind: 'read',
          title: 'read_file',
          input: { Path: '/repo/src/still-open.ts' },
          status: 'in_progress',
          startedAt: 4000,
        },
        { kind: 'text', itemId: 'kt-t3:2', text: 'flushed-prefix' },
      ],
      4000,
      4050,
    );
    await waitFor(() => {
      expect(screen.queryByTestId(`live-stream-${leadB}`)).not.toBeInTheDocument();
      const turn = screen.getAllByTestId('timeline-turn').at(-1)!;
      expect(within(turn).getByTestId('turn-process-tail')).toHaveTextContent('still-open.ts');
      const texts = within(turn).getAllByTestId('turn-text');
      expect(texts.at(-1)).toHaveTextContent('post-segment-tail');
      expect(texts.at(-1)).not.toHaveTextContent('flushed-prefix');
      expect(within(turn).getAllByText('flushed-prefix')).toHaveLength(1);
    });
  });

  it('Live streams & segment flushes preserve open tools across foreground, background, nav & tab switches', async () => {
    let omitActiveOnce = false;
    const { h, seed, user } = await bootStandardApp({
      withoutPendingItems: true,
      overrideCall: async (m, p, fb, { seed: s }) => {
        if (m === 'task/get' && omitActiveOnce && (p as CommandParams<'task/get'>).taskId === s.taskUiId) {
          omitActiveOnce = false;
          const { activeTurns: _omit, ...rest } = (await fb()) as CommandResult<'task/get'>;
          return rest as CommandResult<typeof m>;
        }
        return fb();
      },
    });

    const turn = await h.startRunningTurn(seed.taskUiId, seed.leadId, '前景与后台流测试');
    await user.click(await screen.findByTestId('timeline-mode-all'));
    act(() => {
      h.claude.emitNorm({
        type: 'tool_call',
        sessionId: turn.handle.sessionId,
        backend: 'claude-code',
        turnId: turn.turnId,
        at: 1000,
        toolCallId: 'tc-fg',
        name: 'read_file',
        kind: 'read',
        title: 'read_file',
        input: { Path: '/repo/src/alpha.ts', StartLine: 1, EndLine: 25 },
        status: 'in_progress',
      });
      h.claude.emitNorm({
        type: 'text_delta',
        sessionId: turn.handle.sessionId,
        backend: 'claude-code',
        turnId: turn.turnId,
        at: 1100,
        messageId: 'm1',
        text: '段前文本',
      });
      h.claude.emitNorm({
        type: 'steer_accepted',
        sessionId: turn.handle.sessionId,
        backend: 'claude-code',
        turnId: turn.turnId,
        at: 1150,
        text: '插话',
      });
    });
    await act(async () => {
      await h.orch.handleMcpTool({ taskId: seed.taskUiId, seatId: seed.leadId, role: 'lead' }, 'board_post', {
        silent: true,
        text: '同步',
      });
    });
    await waitFor(() => {
      const live = screen.getByTestId(`live-stream-${seed.leadId}`);
      expect(live).toHaveTextContent('alpha.ts');
      expect(live).toHaveTextContent('L1-25');
      expect(live).not.toHaveTextContent('段前文本');
      expect(screen.getByTestId('live-steered-badge')).toHaveTextContent('已接收插话');
    });

    await user.click(screen.getByRole('button', { name: '成员' }));
    await user.click(screen.getByTestId('sidebar-task-task-ui-polish'));
    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    await user.click(screen.getByRole('tab', { name: '对话' }));
    expect(screen.getByTestId(`live-stream-${seed.leadId}`)).toHaveTextContent('alpha.ts');

    await user.click(screen.getByTestId('sidebar-task-task-solo-cache'));
    await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
    act(() => {
      h.claude.emitNorm({
        type: 'tool_update',
        sessionId: turn.handle.sessionId,
        backend: 'claude-code',
        turnId: turn.turnId,
        at: 1350,
        toolCallId: 'tc-fg',
        status: 'completed',
        output: 'export const alphaResult = "ok";',
      });
      h.claude.emitNorm({
        type: 'text_delta',
        sessionId: turn.handle.sessionId,
        backend: 'claude-code',
        turnId: turn.turnId,
        at: 1500,
        messageId: 'm2',
        text: '后台增量回复已保留',
      });
    });
    omitActiveOnce = true;
    await user.click(screen.getByTestId('sidebar-task-task-ui-polish'));
    await waitFor(() => expect(screen.getByTestId(`live-stream-${seed.leadId}`)).toHaveTextContent('后台增量回复已保留'));
    await user.click(within(screen.getByTestId(`live-stream-${seed.leadId}`)).getByTestId('turn-process-toggle'));
    expect(screen.getByTestId(`live-stream-${seed.leadId}`)).toHaveTextContent('350ms');
    await user.click(within(screen.getByTestId(`live-stream-${seed.leadId}`)).getByTestId('tool-inspect-btn'));
    expect(await screen.findByTestId('tool-inspector-output')).toHaveTextContent('alphaResult');
  });

  it('board/appended during in-flight loadTaskBundle is folded and never overwritten', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const entered = createDeferred<void>();
    const pageDeferred = createDeferred<CommandResult<'board/page'>>();
    let delayedOnce = false;
    const { client: wrapper, emit } = wrapKernelClient(h.client, async (m, _p, fb) => {
      if (m === 'board/page' && !delayedOnce) {
        delayedOnce = true;
        entered.resolve();
        return (await pageDeferred.promise) as CommandResult<typeof m>;
      }
      return fb();
    });
    render(<App injectedClient={wrapper} />);
    await entered.promise;
    emit(
      'board/appended',
      {
        event: makeBoardEvent({
          taskId: seed.taskUiId,
          seq: 99,
          kind: 'agent_message',
          from: { kind: 'seat', seatId: seed.leadId },
          body: '并发刷新期间抵达的实时消息B06',
          fromSnapshot: { handle: '主理', modelId: 'claude-opus-5-5', backend: 'claude-code' },
          createdAt: Date.now(),
        }),
      },
      999,
    );
    pageDeferred.resolve(await h.client.call('board/page', { taskId: seed.taskUiId, limit: 200 }));
    expect(await screen.findByText('并发刷新期间抵达的实时消息B06')).toBeInTheDocument();
  });

  it('StrictMode double-mount cleans up listeners and surfaces runtime kernel crash status', async () => {
    const frameListeners = new Set<(frame: RpcFrame) => void>();
    const statusListeners = new Set<(info: DesktopRuntimeInfo) => void>();
    const okInfo: DesktopRuntimeInfo = {
      isElectron: true,
      kernelReady: true,
      kernelError: null,
      kernelEntryPath: '/fake/entry-electron.js',
      appVersion: '0.1.0',
      platform: 'darwin',
    };
    const fakeDesktop: SwarmDesktopApi = {
      getRuntimeInfo: async () => okInfo,
      retryKernel: async () => okInfo,
      requestKernelPort: async () => ({ ok: true }),
      sendKernelFrame: () => {},
      onKernelFrame: (cb) => {
        frameListeners.add(cb);
        return () => frameListeners.delete(cb);
      },
      onKernelStatus: (cb) => {
        statusListeners.add(cb);
        return () => statusListeners.delete(cb);
      },
      selectDirectory: async () => null,
      openInFinder: async () => ({ ok: true }),
      openInTerminal: async () => ({ ok: true }),
      notify: async () => {},
    };
    const prev = window.swarmDesktop;
    window.swarmDesktop = fakeDesktop;
    try {
      const { unmount } = render(
        <React.StrictMode>
          <App />
        </React.StrictMode>,
      );
      await waitFor(() => {
        expect(frameListeners.size).toBe(1);
        expect(statusListeners.size).toBe(1);
      });
      act(() => {
        for (const cb of statusListeners) cb({ ...okInfo, kernelReady: false, kernelError: 'Tutti 内核进程异常退出（code=1）。' });
      });
      await waitFor(() => {
        expect(screen.getByText(/内核进程异常退出/)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '重试连接' })).toBeInTheDocument();
      });
      unmount();
      expect(frameListeners.size).toBe(0);
      expect(statusListeners.size).toBe(0);
    } finally {
      window.swarmDesktop = prev;
    }
  });

  it('creating a new task clears Task A liveStreams without leaking', async () => {
    const { seed, emit, user } = await bootStandardApp({ projectDir: createTempDir('swarmide-iso-'), withoutPendingItems: true });

    emit('turn/item', textTurnDelta(seed.taskUiId, seed.leadId, '任务A专属实时流式输出', Date.now()), 701);
    expect(await screen.findByText('任务A专属实时流式输出')).toBeInTheDocument();

    await user.click(screen.getByTestId('new-task-btn'));
    await screen.findByRole('heading', { name: '新任务' });
    expect(screen.queryByText('任务A专属实时流式输出')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('composer-editor'));
    await user.keyboard('全新任务B首条指令');
    await user.click(screen.getByTestId('composer-send-btn'));
    await screen.findByRole('heading', { name: '全新任务B首条指令' });
    expect(screen.queryByText('任务A专属实时流式输出')).not.toBeInTheDocument();
  });
});
