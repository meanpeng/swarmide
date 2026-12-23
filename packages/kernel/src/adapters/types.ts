import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AbsPath,
  ApprovalDecision,
  AssignmentNeeds,
  BackendKind,
  BackendModelList,
  Effort,
  EngineCapabilities,
  EngineSessionId,
  NormEvent,
  PlanEntry,
  QuotaSnapshot,
  SessionHandle,
  SessionOpenOptions,
  SlashCommandItem,
  ToolKind,
  TurnId,
  UserTurnInput,
} from '@swarmide/shared';
import { asArray, asRecord } from '../util/json';
import { Emitter } from '../util/emitter';
import { newId } from '../util/ids';
import { PidRegistry, systemInspector, type ProcessInspector } from '../util/proc';
import { spawnLineProcess, type SpawnFn } from '../util/transport';
import type { ApprovalRaw } from './approval-raw';
import { childEnv } from '../util/bins';

export type AdapterErrorCode = 'not_running' | 'unsupported' | 'unavailable' | 'busy' | 'protocol' | 'unknown_session';

export class AdapterError extends Error {
  constructor(
    readonly code: AdapterErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AdapterError';
  }
}

export type AdapterControl =
  | { type: 'write_lock'; sessionId: EngineSessionId; frozen: boolean; reason: string }
  | { type: 'background'; sessionId: EngineSessionId; running: number }
  /** The engine began a turn the kernel did not send (a finished background task woke it). Emitted before its events. */
  | { type: 'self_turn'; sessionId: EngineSessionId; turnId: TurnId };

type ExecFn = (
  cmd: string,
  args: string[],
  opts: { timeoutMs: number; env: Record<string, string | undefined> },
) => Promise<{ stdout: string; stderr: string; code: number | null }>;

const systemExec: ExecFn = (cmd, args, opts) =>
  new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: opts.timeoutMs, env: opts.env as NodeJS.ProcessEnv, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
        resolve({ stdout: String(stdout), stderr: String(stderr), code });
      },
    );
  });

export const BACKEND_CAPABILITIES_BY_PERMISSION: Readonly<
  Record<BackendKind, Readonly<Record<'read_only' | 'auto_edit' | 'full_access', readonly string[]>>>
> = {
  'claude-code': {
    read_only: ['read', 'swarm_mcp'],
    auto_edit: ['read', 'write', 'shell_sandbox', 'web_search', 'swarm_mcp'],
    full_access: ['read', 'write', 'shell', 'web_search', 'swarm_mcp'],
  },
  codex: {
    read_only: ['read', 'shell_readonly', 'swarm_mcp'],
    auto_edit: ['read', 'write', 'shell_sandbox', 'swarm_mcp'],
    full_access: ['read', 'write', 'shell', 'swarm_mcp'],
  },
  antigravity: {
    read_only: ['read', 'web_search', 'swarm_mcp'],
    auto_edit: ['read', 'write', 'shell_sandbox', 'web_search', 'swarm_mcp'],
    full_access: ['read', 'write', 'shell', 'web_search', 'swarm_mcp'],
  },
};

export interface AdapterDeps {
  bin: string | null;
  env: Record<string, string | undefined>;
  spawn: SpawnFn;
  exec: ExecFn;
  now: () => number;
  inspector: ProcessInspector;
  pids: PidRegistry;
  clientVersion: string;
  /** Absolute paths agents must never read, on top of the fixed credential stores (the kernel's own data). */
  protectedPaths?: readonly string[];
}

export function defaultDeps(partial: Partial<AdapterDeps> & { bin: string | null }): AdapterDeps {
  return {
    env: process.env,
    spawn: spawnLineProcess,
    exec: systemExec,
    now: Date.now,
    inspector: systemInspector,
    pids: new PidRegistry(null),
    clientVersion: '0.1.0',
    ...partial,
  };
}

export interface EngineAdapter {
  readonly backend: BackendKind;
  probe(): Promise<EngineCapabilities>;
  open(opts: SessionOpenOptions): Promise<SessionHandle>;
  send(handle: SessionHandle, input: UserTurnInput): Promise<TurnId>;
  steer(handle: SessionHandle, input: UserTurnInput): Promise<void>;
  interrupt(handle: SessionHandle): Promise<void>;
  respondApproval(handle: SessionHandle, nativeRequestId: string, decision: ApprovalDecision): Promise<void>;
  compact(handle: SessionHandle): Promise<void>;
  setModel(handle: SessionHandle, modelId: string, effort: Effort | null): Promise<void>;
  close(handle: SessionHandle): Promise<void>;
  readQuota(): Promise<QuotaSnapshot[]>;
  onEvent(listener: (event: NormEvent) => void): () => void;
}

export type SessionPermissions = Pick<SessionOpenOptions, 'permission' | 'grants'> & { unattended: boolean };

/** Changes whenever the open-time sandbox would differ, so the kernel reopens the session at the next turn. */
export function sessionPermissionFingerprint({ permission, unattended, grants }: SessionPermissions): string {
  const g = grants && (grants.hosts.length || grants.localServer) ? `:${[...grants.hosts].sort().join(',')}:${grants.localServer}` : '';
  return `${permission}:${unattended}${g}`;
}

/** `accountKey`: the source's stable account identity, used to keep account numbering fixed; never persisted on the snapshot. */
export type SupplementalSnapshot = QuotaSnapshot & { accountKey?: string };

export interface SupplementalQuotaSource {
  readonly backends: readonly BackendKind[];
  read(now: number): Promise<Partial<Record<BackendKind, SupplementalSnapshot[]>>>;
}

export interface AdapterTurnMetrics {
  /** The adapter receives a native elapsed duration for the turn. */
  readonly durationReported: boolean;
  /** Whether turn totals can add cache usage or the adapter supplies a cumulative usage snapshot. */
  readonly inputCacheSource: 'usage' | 'turn_end';
}

const TURN_METRICS: Record<BackendKind, AdapterTurnMetrics> = {
  'claude-code': { durationReported: true, inputCacheSource: 'turn_end' },
  codex: { durationReported: false, inputCacheSource: 'usage' },
  antigravity: { durationReported: false, inputCacheSource: 'turn_end' },
};

/**
 * Which assignment needs each backend's sandbox can grant (null: supported), from the 2026-12-10 probes in
 * docs/CAPABILITY_GRANTS.md §4.2. Antigravity binds locally by default but can only switch all network on or off.
 */
const GRANT_SUPPORT: Record<BackendKind, Record<keyof AssignmentNeeds, string | null>> = {
  'claude-code': { hosts: null, localServer: null },
  codex: { hosts: null, localServer: null },
  antigravity: { hosts: 'Antigravity 的沙箱只能整体开关网络，不能按域名放行', localServer: null },
};

export function grantGapsFor(backend: BackendKind, needs: AssignmentNeeds): string[] {
  const s = GRANT_SUPPORT[backend];
  return [needs.hosts?.length ? s.hosts : null, needs.localServer ? s.localServer : null].filter((r): r is string => r !== null);
}

export function turnMetricsFor(adapter: Pick<KernelAdapter, 'backend' | 'turnMetrics'>): AdapterTurnMetrics {
  // Structural adapters injected by callers can keep the backend defaults or supply their own metrics policy.
  return adapter.turnMetrics ?? TURN_METRICS[adapter.backend];
}

export interface KernelAdapter extends EngineAdapter {
  readonly supplementalQuotaSource?: SupplementalQuotaSource;
  readonly turnMetrics?: AdapterTurnMetrics;
  /** Resolves backend-specific precedence between supplemental and native snapshots. */
  refreshQuota?(supplemental: readonly QuotaSnapshot[]): Promise<QuotaSnapshot[]>;
  listSlashCommands?(projectDir?: AbsPath | null): SlashCommandItem[];
  /** False when the adapter manages its sandbox independently of the fallback preference. */
  readonly sandboxFallback?: false | { unavailableNotice?: string };
  supportsNativeSandbox?(): boolean;
  /** Identifies open-time permission configuration without exposing settings or credentials. */
  sessionConfigFingerprint?(permissions: SessionPermissions): string;
  /**
   * Why this backend's sandboxed sessions cannot be granted these needs (empty: all supported). An adapter without
   * this method supports no grants at all.
   */
  grantGaps?(needs: AssignmentNeeds): string[];
  readonly capabilities: EngineCapabilities;
  listModels(): Promise<BackendModelList>;
  compactMode(handle: SessionHandle): 'native' | 'summary_relay';
  isTurnActive(handle: SessionHandle): boolean;
  onControl(listener: (c: AdapterControl) => void): () => void;
  shutdown(): Promise<void>;
}

type NormEventBody = NormEvent extends infer E ? (E extends NormEvent ? Omit<E, 'sessionId' | 'backend' | 'turnId' | 'at'> : never) : never;

export abstract class AdapterBase {
  abstract readonly backend: BackendKind;
  abstract readonly capabilities: EngineCapabilities;
  get turnMetrics(): AdapterTurnMetrics {
    return TURN_METRICS[this.backend];
  }
  supportsNativeSandbox(): boolean {
    return this.capabilities.sandbox === 'cli';
  }
  sessionConfigFingerprint(permissions: SessionPermissions): string {
    return sessionPermissionFingerprint(permissions);
  }
  grantGaps(needs: AssignmentNeeds): string[] {
    return grantGapsFor(this.backend, needs);
  }
  protected readonly events = new Emitter<NormEvent>();
  protected readonly control = new Emitter<AdapterControl>();
  protected version = 'unknown';

  constructor(protected readonly deps: AdapterDeps) {}
  onEvent(listener: (event: NormEvent) => void): () => void {
    return this.events.on(listener);
  }
  onControl(listener: (c: AdapterControl) => void): () => void {
    return this.control.on(listener);
  }
  protected emit(ev: NormEvent): void {
    this.events.emit(ev);
  }

  protected base(sessionId: EngineSessionId, turnId: TurnId | null) {
    return { sessionId, backend: this.backend, turnId, at: this.deps.now() };
  }

  protected emitEv(sessionId: EngineSessionId, turnId: TurnId | null, ev: NormEventBody): void {
    this.events.emit({ ...this.base(sessionId, turnId), ...ev } as NormEvent);
  }

  protected requireSession<S>(map: Map<EngineSessionId, S>, handle: SessionHandle): S {
    const s = map.get(handle.sessionId);
    if (!s) throw new AdapterError('unknown_session', `no ${this.backend} session ${handle.sessionId}`);
    return s;
  }

  protected trackPid(pid: number | null | undefined, marker: string): void {
    if (pid) this.deps.pids.add({ pid, backend: this.backend, marker, startedAt: this.deps.now() });
  }

  protected untrackPid(pid: number | null | undefined): void {
    if (pid) this.deps.pids.remove(pid);
  }

  protected nextTurnId(prefix: string, seq: number): TurnId {
    return `${prefix}:t${seq}-${newId('r').slice(2, 8)}` as TurnId;
  }

  protected modelListError(err: unknown): BackendModelList {
    return { backend: this.backend, models: [], fetchedAt: this.deps.now(), error: (err as Error).message };
  }

  protected emitCrash(
    sid: EngineSessionId,
    turn: { id: TurnId; startedAt: number } | null,
    closing: boolean,
    info: { code: number | null; signal: string | null; error: string | null },
    fallbackMsg: string,
  ): void {
    if (!closing) {
      this.emitEv(sid, turn?.id ?? null, { type: 'error', kind: 'crash', message: info.error ?? fallbackMsg, retryable: true });
      if (turn)
        this.emitEv(sid, turn.id, { type: 'turn_end', stopReason: 'error', totals: null, durationMs: this.deps.now() - turn.startedAt });
    }
    this.emitEv(sid, null, { type: 'session_closed', exitCode: info.code, signal: info.signal });
  }

  protected requireBin(): string {
    if (!this.deps.bin)
      throw new AdapterError('unavailable', `${this.backend} CLI not found (checked env override, known install paths and PATH)`);
    return this.deps.bin;
  }

  protected async cliVersion(): Promise<string> {
    if (!this.deps.bin) return 'not_found';
    const r = await this.deps.exec(this.deps.bin, ['--version'], { timeoutMs: 15000, env: childEnv(this.deps.env) });
    const m = (r.stdout + r.stderr).match(/\d+\.\d+\.\d+[\w.-]*/);
    return m ? m[0] : r.code === 0 ? r.stdout.trim() || 'unknown' : 'unknown';
  }
}

export function toolKindFromName(name: string): ToolKind {
  const n = name.toLowerCase();
  if (n.startsWith('mcp__') || n.startsWith('mcp_')) return 'mcp';
  if (/^(read|view|read_file|view_file|notebookread)$/.test(n)) return 'read';
  if (/^(write|edit|multiedit|notebookedit|write_file|replace_file_content|edit_file|apply_patch)$/.test(n)) return 'edit';
  if (/^(glob|grep|ls|list_dir|find_by_name|grep_search|search)$/.test(n)) return 'search';
  if (/^(bash|run_command|shell|exec|command)$/.test(n)) return 'execute';
  if (/^(webfetch|websearch|read_url_content|search_web|fetch)$/.test(n)) return 'fetch';
  if (/^(todowrite|think|exitplanmode|enterplanmode)$/.test(n)) return 'think';
  if (/delete|remove/.test(n)) return 'delete';
  return 'other';
}

export function approvalKindFromTool(kind: ToolKind): ApprovalRaw['kind'] {
  return kind === 'mcp'
    ? 'mcp_tool'
    : kind === 'execute'
      ? 'command'
      : kind === 'edit' || kind === 'delete' || kind === 'move'
        ? 'file_change'
        : 'other';
}

const IMAGE_MIME: Record<string, string> = { '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp' };

export function readImageBase64(filePath: string): { mimeType: string; data: string } | null {
  try {
    return {
      mimeType: IMAGE_MIME[path.extname(filePath).toLowerCase()] ?? 'image/jpeg',
      data: fs.readFileSync(filePath).toString('base64'),
    };
  } catch {
    return null;
  }
}

export const clamp01 = (n: number): number => Math.max(0, Math.min(1, n));

export function parseIsoMs(v: unknown): number | null {
  const ms = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

export function parsePlanEntries(raw: unknown, opts: { stepFirst?: boolean; camelInProgress?: boolean } = {}): PlanEntry[] {
  return asArray(raw)
    .map(asRecord)
    .map((e) => ({
      content: String((opts.stepFirst ? (e.step ?? e.content ?? e.title) : (e.content ?? e.title)) ?? ''),
      status:
        e.status === 'completed' || e.status === 'done'
          ? 'completed'
          : e.status === 'in_progress' || (opts.camelInProgress && e.status === 'inProgress')
            ? 'in_progress'
            : 'pending',
    }));
}
