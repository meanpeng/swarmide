import type { SyncContext } from '../sync/context';
import { bindEvent, bindRpc } from './rpc';

/**
 * Feature controllers: typed, `async`-guarded wrappers over kernel commands that are consumed by a
 * single feature view and carry no shared store state (settings panels, file browser, git,
 * terminal, checkpoints). Views call these instead of `client.call('…')`; shared/raced state keeps
 * going through `SwarmActions`. Each method resolves the current client at call time, so a view
 * that re-subscribes on client identity change (select `s.client`) needs no client reference.
 */
export function createControllers(ctx: SyncContext) {
  const rpc = <M extends Parameters<typeof bindRpc>[1]>(m: M) => bindRpc(ctx, m);
  return {
    settings: {
      getConcurrency: rpc('concurrencySettings/get'),
      setConcurrency: rpc('concurrencySettings/set'),
      getRecoverySettings: rpc('recoverySettings/get'),
      setRecoverySettings: rpc('recoverySettings/set'),
      getPermissionSettings: rpc('permissionSettings/get'),
      setPermissionSettings: rpc('permissionSettings/set'),
      testPermissionAi: rpc('permissionSettings/testAi'),
      getSubscriptionTiers: rpc('subscriptionTiers/get'),
      setSubscriptionTiers: rpc('subscriptionTiers/set'),
      getHiringModels: rpc('hiringModels/get'),
      setHiringModels: rpc('hiringModels/set'),
      listModels: rpc('models/list'),
      listTaskAllowlist: rpc('taskAllowlist/list'),
      revokeTaskAllowlist: rpc('taskAllowlist/revoke'),
    },
    codexAccounts: {
      get: rpc('codexAccounts/get'),
      login: rpc('codexAccounts/login'),
      cancelLogin: rpc('codexAccounts/cancelLogin'),
      update: rpc('codexAccounts/update'),
      setCurrent: rpc('codexAccounts/setCurrent'),
      remove: rpc('codexAccounts/remove'),
      setAutoSwitch: rpc('codexAccounts/setAutoSwitch'),
      onUpdated: bindEvent(ctx, 'codexAccounts/updated'),
    },
    environment: {
      get: rpc('projectEnv/get'),
      set: rpc('projectEnv/set'),
      trial: rpc('projectEnv/trial'),
      worktree: rpc('projectEnv/worktree'),
      run: rpc('projectEnv/run'),
      cancel: rpc('projectEnv/cancel'),
      onUpdated: bindEvent(ctx, 'projectEnv/updated'),
    },
    scorecards: { models: rpc('model/scorecards'), task: rpc('task/metrics') },
    workspace: {
      listDir: rpc('workspace/listDir'),
      readFile: rpc('workspace/readFile'),
      listFiles: rpc('workspace/files'),
      search: rpc('search/query'),
      listSlashCommands: rpc('slash/list'),
      previewRoute: rpc('composer/previewRoute'),
      send: rpc('composer/send'),
    },
    git: {
      listDeliveries: rpc('delivery/list'),
      deliveryDiff: rpc('delivery/diff'),
      status: rpc('git/status'),
      commit: rpc('git/commit'),
      revert: rpc('git/revert'),
      initPreview: rpc('git/initPreview'),
      initApply: rpc('git/initApply'),
      branches: rpc('git/branches'),
      switchBranch: rpc('git/switchBranch'),
      createBranch: rpc('git/createBranch'),
      pull: rpc('git/pull'),
      history: rpc('git/history'),
      patch: rpc('git/patch'),
      push: rpc('git/push'),
      createPr: rpc('git/prCreate'),
      checks: rpc('git/checks'),
      mergePreview: rpc('merge/preview'),
      mergeCheck: rpc('merge/check'),
      mergeApply: rpc('merge/apply'),
      onMergeCheckUpdated: bindEvent(ctx, 'merge/checkUpdated'),
    },
    terminal: {
      open: rpc('terminal/open'),
      list: rpc('terminal/list'),
      history: rpc('terminal/history'),
      write: rpc('terminal/write'),
      resize: rpc('terminal/resize'),
      close: rpc('terminal/close'),
      onOutput: bindEvent(ctx, 'terminal/output'),
      onExit: bindEvent(ctx, 'terminal/exit'),
    },
    history: {
      getCheckpoint: rpc('checkpoint/get'),
      rollbackCheckpoint: rpc('checkpoint/rollback'),
      forkCheckpoint: rpc('checkpoint/fork'),
      boardPage: rpc('board/page'),
      turnSteps: rpc('turn/steps'),
    },
  } as const;
}

export type SwarmControllers = ReturnType<typeof createControllers>;
