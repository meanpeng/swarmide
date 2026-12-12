import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { BackendKind, BoardRecord, BoardEventKind, ReviewBlocker, ReviewVerdict, Seat, Task } from '@swarmide/shared';
import type { AssignmentFlow } from '../../src/orchestrator/assignments/assignment-flow';
import type { CheckedDelivery } from '../../src/orchestrator/assignments/assignment-submission';
import { waitFor, withFakeCapabilities } from './adapters';
import { hireSeats, useEnv, type Env, type FlowAdapter } from './flow';

type TaskOptions = Parameters<Env['orch']['createTask']>[0];
type Hires = Parameters<typeof hireSeats>[3];
type AssignReceipt = Awaited<ReturnType<AssignmentFlow['assign']>>;
type VerdictReceipt = Awaited<ReturnType<AssignmentFlow['reviewVerdict']>>;
type Turn = FlowAdapter['sent'][number];

interface ScenarioOptions {
  autoFinish?: boolean;
  limits?: Parameters<typeof useEnv>[1];
  capabilities?: Partial<Record<BackendKind, Parameters<typeof withFakeCapabilities>[1]>>;
}

export function createScenario(t: TestContext, options: ScenarioOptions = {}) {
  const env = useEnv(t, options.limits);
  const adapters: Record<BackendKind, FlowAdapter> = { 'claude-code': env.claude, codex: env.codex, antigravity: env.agy };
  for (const adapter of Object.values(adapters)) {
    adapter.autoFinish = options.autoFinish ?? true;
    withFakeCapabilities(adapter, options.capabilities?.[adapter.backend]);
  }
  return {
    env,
    adapters,
    async createTask(options: Partial<TaskOptions> = {}) {
      const { task } = await env.orch.createTask({
        projectDir: null,
        lead: { backend: 'claude-code', modelId: 'm', effort: null },
        permission: 'ask',
        ...options,
      });
      return new ScenarioTask(env, adapters, task);
    },
  };
}

class ScenarioTask {
  constructor(
    private readonly env: Env,
    private readonly adapters: Record<BackendKind, FlowAdapter>,
    readonly task: Task,
  ) {}

  seat(handle: string): Seat {
    const seat = this.env.store.tasks.seatByHandle(this.task.id, handle);
    assert.ok(seat, `missing scenario member @${handle}`);
    return seat;
  }

  async hire(...members: Hires): Promise<this> {
    await hireSeats(this.env.orch, this.task.id, this.task.leadSeatId, members);
    return this;
  }

  call(handle: string, tool: string, args: Record<string, unknown> = {}): Promise<unknown> {
    return this.callAs(this.seat(handle), tool, args);
  }

  private callAs(seat: Pick<Seat, 'id' | 'role'>, tool: string, args: Record<string, unknown>): Promise<unknown> {
    return this.env.orch.handleMcpTool({ taskId: this.task.id, seatId: seat.id, role: seat.role }, tool, args);
  }

  async assign(seatHandle: string, brief: string, checkers: string[], title = '测试派活') {
    const assigned = (await this.callAs({ id: this.task.leadSeatId, role: 'lead' }, 'assign', {
      title,
      seatHandle,
      brief,
      checkers,
    })) as AssignReceipt;
    const { assignmentId } = assigned;
    return {
      ...assigned,
      submit: async (summary: string) => {
        const delivery = (await this.call(seatHandle, 'submit_for_review', { assignmentId, summary })) as CheckedDelivery;
        return {
          ...delivery,
          verdict: (
            checker: string,
            verdict: ReviewVerdict['verdict'],
            findings: {
              blockers?: ReviewBlocker[];
              suggestions?: string[];
            } = {},
          ) =>
            this.call(checker, 'review_verdict', {
              assignmentId,
              round: delivery.reviewRound,
              reviewedSha: delivery.deliverySha,
              verdict,
              ...findings,
            }) as Promise<VerdictReceipt>,
        };
      },
    };
  }

  async expectEvent(kind: BoardEventKind, matches: (event: BoardRecord) => boolean = () => true): Promise<BoardRecord> {
    let found: BoardRecord | undefined;
    await waitFor(
      () =>
        this.env.emitted.some(({ event, payload }) => {
          if (event !== 'board/appended') return false;
          const row = (payload as { event: BoardRecord }).event;
          if (row.taskId !== this.task.id || row.kind !== kind || !matches(row)) return false;
          found = row;
          return true;
        }),
      `scenario board event ${kind}`,
    );
    return found!;
  }

  async expectTurn(handle: string, matches: (turn: Turn) => boolean = () => true): Promise<Turn> {
    const seat = this.seat(handle);
    let found: Turn | undefined;
    await waitFor(() => {
      found = this.adapters[seat.model.backend].sent.findLast((turn) => {
        const session = this.env.store.runtime.getSession(turn.handle.sessionId);
        return session?.taskId === this.task.id && session.seatId === seat.id && matches(turn);
      });
      return found !== undefined;
    }, `scenario turn for @${handle}`);
    return found!;
  }
}
