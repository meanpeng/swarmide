import { CONTRACT_VERSION, type BackendKind, type KernelClient } from '@swarmide/shared';
import type { SwarmState } from '../swarmTypes';
import { seedModelListsFromTalent } from '../taskState';
import { SKIP, errorMsg, type SyncContext } from './context';
import type { StoreParts } from './parts';

const BACKENDS: BackendKind[] = ['claude-code', 'codex', 'antigravity'];

/** Refreshes one backend's model catalog; keeps a non-empty list when the refresh only reports an error. */
export async function refreshModels(ctx: SyncContext, c: KernelClient, backend: BackendKind, gen: number): Promise<boolean> {
  const lists = await c.call('models/list', { backend }).catch(() => []);
  if (ctx.connectionGen !== gen) return false;
  const incoming = lists.find((l) => l.backend === backend);
  if (!incoming) return false;
  const prev = ctx.state.modelLists;
  if (!(prev.find((l) => l.backend === backend)?.models.length && incoming.error)) {
    ctx.setState({ modelLists: [...prev.filter((l) => l.backend !== backend), incoming] }, SKIP);
  }
  return incoming.models.length > 0;
}

/**
 * Handshake + initial hydration for a freshly bound client: contract check, task list and talent
 * bundle, first task bundle, then background model catalogs and quotas. Every await re-checks
 * `connectionGen` so a reconnect mid-bootstrap never applies stale data.
 */
export async function bootstrapClient(parts: StoreParts, c: KernelClient, gen: number): Promise<void> {
  const { ctx, approvals, taskList, talent, activeTask, experience } = parts;
  approvals.resetDecided();
  ctx.bootstrapGen = 0;
  ctx.setState({ loading: true, connectionError: null });
  try {
    const hello = await c.call('kernel/hello', { uiVersion: '0.1.0', contractVersion: CONTRACT_VERSION });
    if (ctx.connectionGen !== gen) return;
    if (hello.contractVersion !== CONTRACT_VERSION) {
      ctx.setState({ connectionError: `前后端契约版本不一致：UI=${CONTRACT_VERSION}，Kernel=${hello.contractVersion}。请重新构建工作区。`, loading: false });
      return;
    }
    ctx.setState({ capabilities: hello.backends }, SKIP);

    const seqs = talent.nextSeqs();
    const listSeq = taskList.beginExternalRequest();
    const [taskListRes, talentList, fieldRecords, talentProfiles] = await Promise.all([
      c.call('task/list', { includeArchived: false }),
      c.call('talent/list', {}),
      c.call('fieldRecord/list', {}).catch(() => []),
      c.call('talent/profiles', {}).catch(() => null),
    ]);
    if (ctx.connectionGen !== gen) return;

    const committedList = taskList.commitExternal(listSeq, taskListRes);
    const bootstrapPatch: Partial<SwarmState> = {
      tasks: committedList,
      modelLists: ctx.state.modelLists.length ? ctx.state.modelLists : seedModelListsFromTalent(talentList),
    };
    talent.applySlices(bootstrapPatch, seqs, talentList, fieldRecords, talentProfiles);
    ctx.setState(bootstrapPatch);
    void approvals.hydrateBackground(c, committedList);

    if (committedList[0]) {
      ctx.setState({ activeTaskId: committedList[0].id });
      await activeTask.loadBundle(c, committedList[0].id);
    }
    if (ctx.connectionGen !== gen) return;

    ctx.bootstrapGen++;
    experience.maybeSyncWorkspace();

    void Promise.allSettled(BACKENDS.map((b) => refreshModels(ctx, c, b, gen))).then(() => {
      if (ctx.connectionGen !== gen) return;
      const seq = talent.nextListSeq();
      void c.call('talent/list', {}).then((list) => {
        if (ctx.connectionGen === gen && talent.isLatestListSeq(seq)) ctx.setState({ talent: list }, SKIP);
      }).catch(() => {});
    });
    for (const b of BACKENDS) {
      void c.call('quota/refresh', { backend: b }).then((snaps) => {
        if (ctx.connectionGen !== gen) return;
        const incoming = snaps.filter((q) => q.backend === b);
        if (incoming.length) ctx.setState({ quotas: [...ctx.state.quotas.filter((q) => q.backend !== b), ...incoming] }, SKIP);
      }).catch(() => {});
    }
  } catch (err) {
    if (ctx.connectionGen === gen) ctx.setState({ connectionError: errorMsg(err) });
  } finally {
    if (ctx.connectionGen === gen) ctx.setState({ loading: false });
  }
}
