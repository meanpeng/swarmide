import type { EngineSessionId, NormEvent, SessionOpenOptions } from '@swarmide/shared';
import { sessionPermissionFingerprint, turnMetricsFor, type AdapterDeps, type KernelAdapter } from '../../src/adapters/types';
import { PidRegistry, type ProcessInspector, type ProcRow } from '../../src/util/proc';
import { Clock, ReplayTransport, type Frame, type ReplayOptions } from './replay';

type FakeCapabilities = Pick<
  KernelAdapter,
  | 'refreshQuota'
  | 'supplementalQuotaSource'
  | 'listSlashCommands'
  | 'sandboxFallback'
  | 'supportsNativeSandbox'
  | 'sessionConfigFingerprint'
  | 'turnMetrics'
>;

export function withFakeCapabilities<T extends KernelAdapter>(adapter: T, capabilities: FakeCapabilities = {}): T {
  return Object.assign(adapter, {
    refreshQuota: () => adapter.readQuota(),
    listSlashCommands: () => [],
    supportsNativeSandbox: () => adapter.capabilities.sandbox === 'cli',
    sessionConfigFingerprint: sessionPermissionFingerprint,
    turnMetrics: turnMetricsFor(adapter),
    ...capabilities,
  });
}

export interface ReplayRig {
  deps: AdapterDeps;
  transport: ReplayTransport;
  clock: Clock;
  spawns: { cmd: string; args: string[]; cwd: string }[];
  execs: { cmd: string; args: string[] }[];
}

export function replayRig(
  frames: Frame[],
  protocol: ReplayOptions['protocol'],
  extra: Partial<AdapterDeps> & { synthetic?: ReplayOptions['synthetic']; execStdout?: string; pid?: number; skippable?: string[] } = {},
): ReplayRig {
  const clock = new Clock();
  const transport = new ReplayTransport(frames, {
    protocol,
    clock,
    synthetic: extra.synthetic ?? (() => ({})),
    pid: extra.pid ?? 4242,
    skippable: extra.skippable ?? [],
  });
  const spawns: ReplayRig['spawns'] = [];
  const execs: ReplayRig['execs'] = [];
  const deps: AdapterDeps = {
    bin: '/fake/bin/cli',
    env: { PATH: '/usr/bin:/bin' },
    spawn: (cmd, args, opts) => {
      spawns.push({ cmd, args, cwd: opts.cwd });
      if (spawns.length > 1) throw new Error(`unexpected second spawn: ${args.join(' ')}`);
      return transport;
    },
    exec: async (cmd, args) => {
      execs.push({ cmd, args });
      return { stdout: extra.execStdout ?? '9.9.9 (fake)', stderr: '', code: 0 };
    },
    now: clock.now,
    inspector: extra.inspector ?? fakeInspector([]),
    pids: new PidRegistry(null),
    clientVersion: 'test',
    ...stripRig(extra),
  };
  return { deps, transport, clock, spawns, execs };
}

function stripRig(e: Record<string, unknown>): Partial<AdapterDeps> {
  const { synthetic: _s, execStdout: _e, pid: _p, inspector: _i, skippable: _k, ...rest } = e;
  return rest as Partial<AdapterDeps>;
}

export function fakeInspector(
  rows: ProcRow[],
  cwds: Record<number, string> = {},
): ProcessInspector & { killed: { pid: number; signal: string }[] } {
  const killed: { pid: number; signal: string }[] = [];
  const alive = new Set(rows.map((r) => r.pid));
  return {
    killed,
    list: () => rows.filter((r) => alive.has(r.pid)),
    cwdOf: (pids) => new Map(pids.filter((p) => cwds[p] !== undefined).map((p) => [p, cwds[p]!] as const)),
    kill: (pid, signal) => {
      killed.push({ pid, signal });
      alive.delete(pid);
      return true;
    },
    isAlive: (pid) => alive.has(pid),
  };
}

export function openOpts(over: Partial<SessionOpenOptions> = {}): SessionOpenOptions {
  return {
    sessionId: 'es_test' as EngineSessionId,
    cwd: '/tmp/swarmide-spike-XXXX',
    modelId: 'sonnet',
    effort: null,
    permission: 'ask',
    systemAppend: null,
    mcpServers: [],
    trimUserExtensions: false,
    resumeNativeId: null,
    addDirs: [],
    ...over,
  };
}

export function collect(adapter: { onEvent(l: (e: NormEvent) => void): () => void }): NormEvent[] {
  const evs: NormEvent[] = [];
  adapter.onEvent((e) => evs.push(e));
  return evs;
}

export function ofType<T extends NormEvent['type']>(evs: NormEvent[], type: T): Extract<NormEvent, { type: T }>[] {
  return evs.filter((e) => e.type === type) as Extract<NormEvent, { type: T }>[];
}

export async function waitFor(pred: () => boolean, label: string, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
