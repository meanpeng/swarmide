import os from 'node:os';
import path from 'node:path';
import type { AbsPath, BackendKind } from '@swarmide/shared';
import { AgyAdapter } from './adapters/agy';
import { resolveBin } from './adapters/bins';
import { ClaudeCodeAdapter } from './adapters/claude';
import { CodexAdapter } from './adapters/codex';
import { defaultDeps, type KernelAdapter } from './adapters/types';
import { Store } from './db/store';
import { SwarmMcpServer } from './mcp/server';
import { Orchestrator, type OrchestratorOptions } from './orchestrator/orchestrator';
import { RosterSync } from './roster/roster';
import { RpcDispatcher } from './rpc/dispatcher';
import { PidRegistry } from './util/proc';
import { WorktreeManager, type WorktreeManagerOptions } from './worktree/manager';

export interface CreateKernelOptions {
  dataDir?: AbsPath; dbPath?: string; worktreeRoot?: AbsPath; rosterPath?: AbsPath;
  socketPath?: string; shimPath?: string;
  adapters?: Partial<Record<BackendKind, KernelAdapter>>;
  startMcp?: boolean; sweepOrphans?: boolean;
  orchestrator?: OrchestratorOptions; worktree?: WorktreeManagerOptions; now?: () => number;
}

export interface KernelInstance {
  readonly dataDir: AbsPath; readonly store: Store; readonly adapters: Record<BackendKind, KernelAdapter>;
  readonly worktrees: WorktreeManager; readonly roster: RosterSync; readonly mcpServer: SwarmMcpServer | null;
  readonly orchestrator: Orchestrator; readonly rpc: RpcDispatcher; readonly pids: PidRegistry;
  close(inflight?: Promise<unknown>): Promise<void>;
}

export const defaultDataDir = (): AbsPath =>
  process.env.SWARMIDE_DATA_DIR ? path.resolve(process.env.SWARMIDE_DATA_DIR) : path.join(os.homedir(), 'Library/Application Support/SwarmIDE');

export async function createKernel(opts: CreateKernelOptions = {}): Promise<KernelInstance> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const dbPath = opts.dbPath ?? path.join(dataDir, 'kernel.sqlite');
  const pids = new PidRegistry(dbPath === ':memory:' ? null : path.join(dataDir, 'pids.json'));
  if (opts.sweepOrphans ?? dbPath !== ':memory:') pids.sweep();
  const now = opts.now ?? Date.now;
  const store = new Store(dbPath);
  const worktrees = new WorktreeManager(store, { ...opts.worktree, worktreeRoot: opts.worktreeRoot ?? opts.worktree?.worktreeRoot, now });
  const roster = new RosterSync(store, { rosterPath: opts.rosterPath, now });
  const adapters: Record<BackendKind, KernelAdapter> = {
    'claude-code': opts.adapters?.['claude-code'] ?? new ClaudeCodeAdapter(defaultDeps({ bin: resolveBin('claude-code').path, pids, now })),
    codex: opts.adapters?.codex ?? new CodexAdapter(defaultDeps({ bin: resolveBin('codex').path, pids, now }), { homeDirectory: path.resolve(dataDir, 'codex-home') }),
    antigravity: opts.adapters?.antigravity ?? new AgyAdapter(defaultDeps({ bin: resolveBin('antigravity').path, pids, now }), { homeDirectory: path.resolve(dataDir, 'agy-home') }),
  };
  const orchestrator = new Orchestrator(store, adapters, worktrees, roster, null, {
    ...opts.orchestrator, dataDir: opts.orchestrator?.dataDir ?? dataDir,
    experienceMirrorEnabled: opts.orchestrator?.experienceMirrorEnabled ?? Boolean(opts.dataDir || dbPath !== ':memory:'), now,
  });
  await orchestrator.reconcileOnStartup();
  let mcpServer: SwarmMcpServer | null = null;
  if (opts.startMcp !== false) {
    mcpServer = new SwarmMcpServer((ctx, toolName, args) => orchestrator.handleMcpTool(ctx, toolName, args), { socketPath: opts.socketPath, shimPath: opts.shimPath });
    await mcpServer.start();
    orchestrator.attachMcpServer(mcpServer);
  }
  const rpc = new RpcDispatcher(orchestrator);
  let closing: Promise<void> | null = null;
  const close = (inflight?: Promise<unknown>): Promise<void> => closing ??= (async () => {
    // Set the orchestrator's closed flag before waiting for in-flight RPCs.
    await Promise.all([orchestrator.shutdown(), inflight]);
    if (mcpServer) await mcpServer.close();
    store.close();
  })();
  return { dataDir, store, adapters, worktrees, roster, mcpServer, orchestrator, rpc, pids, close };
}
