/**
 * @swarmide/kernel — headless harness kernel.
 * MUST NOT import 'electron'. Runs under Electron utilityProcess (`dist/entry-electron.js`)
 * or plain Node (`dist/entry-stdio.js` / in-process `createKernel`).
 */
import type { CommandName, KernelClient } from '@swarmide/shared';
import type { v2 as CodexV2 } from '@swarmide/shared/codex';
import { CONTRACT_VERSION } from '@swarmide/shared';
import type { EngineAdapter } from './adapters/types';

export const KERNEL_CONTRACT_VERSION: string = CONTRACT_VERSION;

/** Compile-time anchor so `npm run typecheck` proves the kernel resolves the shared + generated contracts. */
export type KernelContractAnchor = {
  adapter: EngineAdapter;
  client: KernelClient;
  command: CommandName;
  codexThreadStart: CodexV2.ThreadStartParams;
};

export { KernelError, toRpcError } from './errors';
export { createKernel, defaultDataDir, type CreateKernelOptions, type KernelInstance } from './kernel';
export {
  Store,
  KernelDatabase,
  TaskSeatRepo,
  BoardQueueRepo,
  WorkflowRepo,
  RuntimeRepo,
  ExecutionRepo,
  ExperienceRepo,
  SCHEMA_VERSION,
  emptyCharter,
  defaultSqlDir,
} from './db/store';
export { ExperienceService, type ExperienceServiceDeps } from './experience/service';
export {
  DEFAULT_EXPORT_SUBDIR,
  resolveMirrorDir,
  findGitRepoRoot,
  assertSafeMirrorDir,
  syncWorkspaceMirror,
  resolveSafeExportDir,
  exportWorkspaceExperience,
} from './experience/mirror';
export {
  normalizeProjectDir,
  workspaceKeyFor,
  seatMirrorFilename,
  titleSimilarity,
  isSimilarTitle,
  SIMILAR_TITLE_THRESHOLD,
} from './experience/similarity';
export { ClaudeCodeAdapter, CLAUDE_CAPABILITIES } from './adapters/claude';
export { buildClaudeArgs } from './adapters/claude-launch';
export { CodexAdapter, CODEX_CAPABILITIES } from './adapters/codex';
export { buildCodexThreadConfig, codexPermission } from './adapters/codex-launch';
export { AgyAdapter, AGY_CAPABILITIES } from './adapters/agy';
export { composeAgyModelId, splitAgyModelId, agyMode } from './adapters/agy-protocol';
export { agyHomeProfile, prepareAgyHome } from './adapters/agy-home';
export { resolveBin, resolveNodeBin, childEnv, augmentedPath } from './util/bins';
export { AdapterError, defaultDeps, type AdapterControl, type AdapterDeps, type EngineAdapter, type KernelAdapter } from './adapters/types';
export { SwarmMcpServer, defaultShimPath, type McpCallerContext, type McpToolHandler } from './mcp/server';
export { ALL_MCP_TOOLS, toolsForRole, isToolAllowedForRole } from './mcp/tools';
export { WorktreeManager, type ProjectInspection, type AutoCommitResult, type IntegrateResult, type SyncResult } from './worktree/manager';
export { canonicalModelId, profileKeyOf, parseProfileKey } from './util/model-keys';
export { roleCategoryOf } from './util/role-category';
export { Coordinator, Coordinator as Orchestrator } from './orchestrator/coordinator';
export type { OrchestratorOptions } from './orchestrator/options';
export { resolveRoute, type RouteResolution } from './orchestrator/mailbox/router';
export {
  evaluatePolicy,
  hardGateReason,
  matchesAllowlist,
  unwrapShell,
  describeSessionApproval,
  isSafeReadOnlyCommand,
  autoEditCommandReason,
  type SessionApprovalInfo,
} from './orchestrator/policy';
export { parseShellLine, readOnlySegmentReason } from './orchestrator/shell-safety';
export { classifyFailure, TRANSIENT_REASON_PREFIX } from './orchestrator/turns/failures';
export { sanitizeReviewFindings, evaluateVerdictTransition } from './orchestrator/assignments/review';
export { RpcDispatcher, KERNEL_VERSION, type AttachedConnection } from './rpc/dispatcher';
export { TokenRateMeter, estimateTokens } from './metrics/rate';
export { contextUsage, emptyTotals, quotaStatus, isExhausted } from './metrics/context';
export { PidRegistry, matchOrphans, killTree, descendantsOf } from './util/proc';
