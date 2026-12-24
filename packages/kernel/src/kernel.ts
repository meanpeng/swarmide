import os from 'node:os';
import path from 'node:path';
import type { AbsPath, BackendKind } from '@swarmide/shared';
import { AgyAdapter } from './adapters/agy';
import { resolveBin } from './util/bins';
import { ClaudeCodeAdapter } from './adapters/claude';
import { kernelProtectedPaths } from './util/deny-read';
import { CodexAdapter } from './adapters/codex';
import { defaultDeps, type KernelAdapter } from './adapters/types';
import { Store } from './db/store';
import { SwarmMcpServer } from './mcp/server';
import { Coordinator } from './orchestrator/coordinator';
import type { OrchestratorOptions } from './orchestrator/options';
import { RpcDispatcher } from './rpc/dispatcher';
import { PidRegistry } from './util/proc';
import { WorktreeManager, type WorktreeManagerOptions } from './worktree/manager';

export interface CreateKernelOptions {
  dataDir?: AbsPath;
  dbPath?: string;
  worktreeRoot?: AbsPath;
  socketPath?: string;
  shimPath?: string;
  adapters?: Partial<Record<BackendKind, KernelAdapter>>;
  startMcp?: boolean;
  sweepOrphans?: boolean;
  orchestrator?: OrchestratorOptions;
  worktree?: WorktreeManagerOptions;
  now?: () => number;
}

export interface KernelInstance {
  readonly dataDir: AbsPath;
  readonly store: Store;
  readonly adapters: Record<BackendKind, KernelAdapter>;
  readonly worktrees: WorktreeManager;
  readonly mcpServer: SwarmMcpServer | null;
  readonly orchestrator: Coordinator;
  readonly rpc: RpcDispatcher;
  readonly pids: PidRegistry;
  close(inflight?: Promise<unknown>): Promise<void>;
}

export const defaultDataDir = (): AbsPath =>
  process.env.SWARMIDE_DATA_DIR
    ? path.resolve(process.env.SWARMIDE_DATA_DIR)
    : path.join(os.homedir(), 'Library/Application Support/SwarmIDE');

export async function createKernel(opts: CreateKernelOptions = {}): Promise<KernelInstance> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const dbPath = opts.dbPath ?? path.join(dataDir, 'kernel.sqlite');
  // One registry per database (the default kernel.sqlite keeps its historical pids.json), so a kernel on its own
  // database never reads or rewrites another kernel's sessions.
  const pids = new PidRegistry(
    dbPath === ':memory:'
      ? null
      : path.basename(dbPath) === 'kernel.sqlite'
        ? path.join(path.dirname(dbPath), 'pids.json')
        : `${dbPath}.pids.json`,
  );
  if (opts.sweepOrphans ?? dbPath !== ':memory:') pids.sweep();
  const now = opts.now ?? Date.now;
  const store = new Store(dbPath);
  const worktrees = new WorktreeManager(store, {
    ...opts.worktree,
    worktreeRoot:
      opts.worktreeRoot ??
      opts.worktree?.worktreeRoot ??
      (opts.dataDir && !process.env.SWARMIDE_WORKTREE_ROOT ? path.join(dataDir, 'worktrees') : undefined),
    now,
  });
  // Agents never read the kernel's database, backups or the private CLI homes, whatever their sandbox.
  const protectedPaths = kernelProtectedPaths(path.resolve(dataDir));
  const deps = (backend: BackendKind) => defaultDeps({ bin: resolveBin(backend).path, pids, now, protectedPaths });
  const adapters: Record<BackendKind, KernelAdapter> = {
    'claude-code': opts.adapters?.['claude-code'] ?? new ClaudeCodeAdapter(deps('claude-code')),
    codex:
      opts.adapters?.codex ??
      new CodexAdapter(deps('codex'), {
        homeDirectory: path.resolve(dataDir, 'codex-home'),
        accountsDirectory: path.resolve(dataDir, 'codex-accounts'),
      }),
    antigravity: opts.adapters?.antigravity ?? new AgyAdapter(deps('antigravity'), { homeDirectory: path.resolve(dataDir, 'agy-home') }),
  };
  const orchestrator = new Coordinator(store, adapters, worktrees, null, {
    ...opts.orchestrator,
    dataDir: opts.orchestrator?.dataDir ?? dataDir,
    experienceMirrorEnabled: opts.orchestrator?.experienceMirrorEnabled ?? Boolean(opts.dataDir || dbPath !== ':memory:'),
    pids,
    now,
  });
  orchestrator.setStartupHold(true);
  await orchestrator.reconcileOnStartup();
  let mcpServer: SwarmMcpServer | null = null;
  if (opts.startMcp !== false) {
    mcpServer = new SwarmMcpServer((ctx, toolName, args) => orchestrator.handleMcpTool(ctx, toolName, args), {
      socketPath: opts.socketPath,
      shimPath: opts.shimPath,
      resolveSeatTools: (ctx) => orchestrator.seatToolProfile(ctx),
    });
    await mcpServer.start();
    orchestrator.attachMcpServer(mcpServer);
  }
  orchestrator.startAutoResumeOnStartup();
  orchestrator.setStartupHold(false);
  const rpc = new RpcDispatcher(orchestrator);
  let closing: Promise<void> | null = null;
  const close = (inflight?: Promise<unknown>): Promise<void> =>
    (closing ??= (async () => {
      // 1. Stop accepting new RPC & MCP requests immediately.
      rpc.stopAccepting();
      mcpServer?.stopAccepting();
      // 2. Wait for in-flight RPC/MCP requests and active turns/sessions to finish cleanly.
      const settled = await Promise.allSettled([orchestrator.shutdown(), rpc.drain(), mcpServer?.drain(), inflight]);
      // 3. Close MCP server (destroy idle sockets, unlink socket path, revoke grants).
      if (mcpServer) await mcpServer.close();
      // 4. Close SQLite database last, after all writers have drained.
      store.close();
      const firstRejected = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (firstRejected) throw firstRejected.reason;
    })());
  return { dataDir, store, adapters, worktrees, mcpServer, orchestrator, rpc, pids, close };
}
