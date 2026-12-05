import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  BackendKind, BackendModelList, EngineAdapter, EngineCapabilities, EngineSessionId, NormEvent, SessionHandle, ToolKind, TurnId,
} from '@swarmide/shared';
import { Emitter } from '../util/emitter';
import { PidRegistry, systemInspector, type ProcessInspector } from '../util/proc';
import { spawnLineProcess, type SpawnFn } from '../util/transport';
import type { ApprovalRaw } from './approval-raw';
import { childEnv } from './bins';

export type AdapterErrorCode = 'not_running' | 'unsupported' | 'unavailable' | 'busy' | 'protocol' | 'unknown_session';

export class AdapterError extends Error {
  constructor(readonly code: AdapterErrorCode, message: string) {
    super(message);
    this.name = 'AdapterError';
  }
}

export type AdapterControl =
  | { type: 'write_lock'; sessionId: EngineSessionId; frozen: boolean; reason: string }
  | { type: 'background'; sessionId: EngineSessionId; running: number };

export type ExecFn = (cmd: string, args: string[], opts: { timeoutMs: number; env: Record<string, string | undefined> }) => Promise<{ stdout: string; stderr: string; code: number | null }>;

export const systemExec: ExecFn = (cmd, args, opts) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: opts.timeoutMs, env: opts.env as NodeJS.ProcessEnv, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      resolve({ stdout: String(stdout), stderr: String(stderr), code });
    });
  });

export interface AdapterDeps {
  bin: string | null;
  env: Record<string, string | undefined>;
  spawn: SpawnFn;
  exec: ExecFn;
  now: () => number;
  inspector: ProcessInspector;
  pids: PidRegistry;
  clientVersion: string;
}

export function defaultDeps(partial: Partial<AdapterDeps> & { bin: string | null }): AdapterDeps {
  return {
    env: process.env, spawn: spawnLineProcess, exec: systemExec, now: Date.now,
    inspector: systemInspector, pids: new PidRegistry(null), clientVersion: '0.1.0', ...partial,
  };
}

export interface KernelAdapter extends EngineAdapter {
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
  protected readonly events = new Emitter<NormEvent>();
  protected readonly control = new Emitter<AdapterControl>();

  constructor(protected readonly deps: AdapterDeps) {}
  onEvent(listener: (event: NormEvent) => void): () => void { return this.events.on(listener); }
  onControl(listener: (c: AdapterControl) => void): () => void { return this.control.on(listener); }
  protected emit(ev: NormEvent): void { this.events.emit(ev); }

  protected base(sessionId: EngineSessionId, turnId: TurnId | null) {
    return { sessionId, backend: this.backend, turnId, at: this.deps.now() };
  }

  protected emitEv(sessionId: EngineSessionId, turnId: TurnId | null, ev: NormEventBody): void {
    this.events.emit({ ...this.base(sessionId, turnId), ...ev } as NormEvent);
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
      if (turn) this.emitEv(sid, turn.id, { type: 'turn_end', stopReason: 'error', totals: null, durationMs: this.deps.now() - turn.startedAt });
    }
    this.emitEv(sid, null, { type: 'session_closed', exitCode: info.code, signal: info.signal });
  }

  protected requireBin(): string {
    if (!this.deps.bin) throw new AdapterError('unavailable', `${this.backend} CLI not found (checked env override, known install paths and PATH)`);
    return this.deps.bin;
  }

  protected async cliVersion(): Promise<string> {
    if (!this.deps.bin) return 'not_found';
    const r = await this.deps.exec(this.deps.bin, ['--version'], { timeoutMs: 15000, env: childEnv(this.deps.env) });
    const m = (r.stdout + r.stderr).match(/\d+\.\d+\.\d+[\w.-]*/);
    return m ? m[0] : r.code === 0 ? (r.stdout.trim() || 'unknown') : 'unknown';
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
  return kind === 'mcp' ? 'mcp_tool' : kind === 'execute' ? 'command' : kind === 'edit' || kind === 'delete' || kind === 'move' ? 'file_change' : 'other';
}

const IMAGE_MIME: Record<string, string> = { '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp' };

export function readImageBase64(filePath: string): { mimeType: string; data: string } | null {
  try {
    return { mimeType: IMAGE_MIME[path.extname(filePath).toLowerCase()] ?? 'image/jpeg', data: fs.readFileSync(filePath).toString('base64') };
  } catch {
    return null;
  }
}
