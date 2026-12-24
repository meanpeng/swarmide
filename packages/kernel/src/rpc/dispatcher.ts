import type {
  CommandName,
  CommandParams,
  CommandResult,
  RpcEventFrame,
  RpcFrame,
  RpcRequestFrame,
  RpcResponseFrame,
} from '@swarmide/shared';
import { KernelError, toRpcError } from '../errors';
import type { Coordinator } from '../orchestrator/coordinator';
import type { KernelEvents } from '../util/kernel-events';
import { createCodexAccountHandlers } from './handlers/codex-accounts';
import { createKnowledgeHandlers } from './handlers/knowledge';
import { createProjectEnvHandlers } from './handlers/project-env';
import { createReviewGateHandlers } from './handlers/review-gate';
import { createTaskBoardHandlers } from './handlers/task-board';
import { createTeamSessionHandlers } from './handlers/team-session';
import type { RpcHandlerMap } from './handlers/types';
import { createWorkspaceHandlers } from './handlers/workspace';
import { parseRpcParams } from './schemas/index';
import { projectLiveBoardEvent } from './board-feed';

export const KERNEL_VERSION = '0.1.0';

export interface AttachedConnection {
  handleFrame(frame: unknown): Promise<void>;
  detach(): void;
}

export class RpcDispatcher {
  private readonly handlers: RpcHandlerMap;
  private accepting = true;
  private readonly inflight = new Set<Promise<unknown>>();

  constructor(
    private readonly orch: Coordinator,
    private readonly kernelVersion: string = KERNEL_VERSION,
  ) {
    this.handlers = {
      ...createTaskBoardHandlers(this.orch, this.kernelVersion),
      ...createTeamSessionHandlers(this.orch),
      ...createReviewGateHandlers(this.orch),
      ...createKnowledgeHandlers(this.orch),
      ...createWorkspaceHandlers(this.orch),
      ...createProjectEnvHandlers(this.orch),
      ...createCodexAccountHandlers(this.orch),
    };
  }

  registeredMethods(): CommandName[] {
    return Object.keys(this.handlers) as CommandName[];
  }

  stopAccepting(): void {
    this.accepting = false;
  }

  async drain(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight]);
    }
  }

  private async invokeTracked<M extends CommandName>(
    method: M,
    params: CommandParams<M>,
    currentEventSeq?: () => number,
  ): Promise<CommandResult<M>> {
    if (!this.accepting) throw new KernelError('conflict', '内核正在关闭，不再接收新的 RPC 请求');
    const fn = this.handlers[method];
    if (!fn) throw new KernelError('bad_request', `unknown RPC method: ${String(method)}`);
    // Validate before executing the handler. Snapshot handlers sample the connection seq synchronously with the read.
    const validated = parseRpcParams(method, params);
    const p = Promise.resolve(fn(validated, currentEventSeq));
    this.inflight.add(p);
    try {
      return await p;
    } finally {
      this.inflight.delete(p);
    }
  }

  call<M extends CommandName>(method: M, params: CommandParams<M>): Promise<CommandResult<M>> {
    return this.invokeTracked(method, params);
  }

  attach(send: (frame: RpcFrame) => void): AttachedConnection {
    let eventSeq = 0;
    let detached = false;
    const unsub = this.orch.onEvent((event, payload) => {
      if (detached) return;
      eventSeq++;
      try {
        if (event === 'board/appended' || event === 'board/updated') {
          const record = (payload as KernelEvents['board/appended']).event;
          send({ kind: 'evt', eventSeq, event, payload: { event: projectLiveBoardEvent(record) } });
        } else {
          send({ kind: 'evt', eventSeq, event, payload } as RpcEventFrame);
        }
      } catch {
        detach();
      }
    });
    const detach = () => {
      if (!detached) {
        detached = true;
        unsub();
      }
    };
    const handleFrame = async (raw: unknown): Promise<void> => {
      if (detached || !raw || typeof raw !== 'object') return;
      const req = raw as Partial<RpcRequestFrame>;
      if (req.kind !== 'req' || typeof req.id !== 'number' || typeof req.method !== 'string') return;
      let res: RpcResponseFrame;
      try {
        const result = await this.invokeTracked(req.method as CommandName, req.params as never, () => eventSeq);
        res = { kind: 'res', id: req.id, ok: true, result } as RpcResponseFrame;
      } catch (err) {
        res = { kind: 'res', id: req.id, ok: false, error: toRpcError(err) };
      }
      if (!detached) {
        try {
          send(res);
        } catch {
          detach();
        }
      }
    };
    return { handleFrame, detach };
  }
}
