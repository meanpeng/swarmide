import type {
  CommandName, CommandParams, CommandResult,
  RpcEventFrame, RpcEvents, RpcFrame, RpcRequestFrame, RpcResponseFrame,
} from '@swarmide/shared';
import { KernelError, toRpcError } from '../errors';
import type { Coordinator } from '../orchestrator/coordinator';
import { createKnowledgeHandlers } from './handlers/knowledge';
import { createReviewGateHandlers } from './handlers/review-gate';
import { createTaskBoardHandlers } from './handlers/task-board';
import { createTeamSessionHandlers } from './handlers/team-session';
import type { RpcHandlerMap } from './handlers/types';
import { createWorkspaceHandlers } from './handlers/workspace';
import { parseRpcParams } from './schemas/index';
import { boardFeedEvent } from '../util/turn-message';

export const KERNEL_VERSION = '0.1.0';

export interface AttachedConnection {
  handleFrame(frame: unknown): Promise<void>;
  detach(): void;
}

export class RpcDispatcher {
  private readonly handlers: RpcHandlerMap;
  private accepting = true;
  private readonly inflight = new Set<Promise<unknown>>();

  constructor(private readonly orch: Coordinator, private readonly kernelVersion: string = KERNEL_VERSION) {
    this.handlers = {
      ...createTaskBoardHandlers(this.orch, this.kernelVersion),
      ...createTeamSessionHandlers(this.orch),
      ...createReviewGateHandlers(this.orch),
      ...createKnowledgeHandlers(this.orch),
      ...createWorkspaceHandlers(this.orch),
    };
  }

  registeredMethods(): CommandName[] {
    return Object.keys(this.handlers) as CommandName[];
  }

  stopAccepting(): void { this.accepting = false; }

  async drain(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight]);
    }
  }

  private async invokeTracked<M extends CommandName>(
    method: M,
    params: CommandParams<M>,
    afterSyncInvoke?: () => void,
  ): Promise<CommandResult<M>> {
    if (!this.accepting) throw new KernelError('conflict', '内核正在关闭，不再接收新的 RPC 请求');
    const fn = this.handlers[method];
    if (!fn) throw new KernelError('bad_request', `unknown RPC method: ${String(method)}`);
    // Validate synchronously (`safeParse`) and execute handler body synchronously up to its first await
    // so callers (e.g. task/get) sample connection eventSeq in the exact same turn that reads SQLite.
    const validated = parseRpcParams(method, params);
    const p = Promise.resolve(fn(validated));
    afterSyncInvoke?.();
    this.inflight.add(p);
    try { return await p; }
    finally { this.inflight.delete(p); }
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
      const projected = event === 'board/appended' || event === 'board/updated'
        ? { event: boardFeedEvent((payload as RpcEvents['board/appended']).event) }
        : payload;
      try { send({ kind: 'evt', eventSeq, event, payload: projected } as RpcEventFrame); }
      catch { detach(); }
    });
    const detach = () => { if (!detached) { detached = true; unsub(); } };
    const handleFrame = async (raw: unknown): Promise<void> => {
      if (detached || !raw || typeof raw !== 'object') return;
      const req = raw as Partial<RpcRequestFrame>;
      if (req.kind !== 'req' || typeof req.id !== 'number' || typeof req.method !== 'string') return;
      let res: RpcResponseFrame;
      try {
        let asOfEventSeq = eventSeq;
        const result = await this.invokeTracked(req.method as CommandName, req.params as never, () => {
          asOfEventSeq = eventSeq;
        });
        if (req.method === 'task/get' && result && typeof result === 'object') {
          (result as CommandResult<'task/get'>).asOfEventSeq = asOfEventSeq;
        }
        res = { kind: 'res', id: req.id, ok: true, result } as RpcResponseFrame;
      } catch (err) {
        res = { kind: 'res', id: req.id, ok: false, error: toRpcError(err) };
      }
      if (!detached) { try { send(res); } catch { detach(); } }
    };
    return { handleFrame, detach };
  }
}
