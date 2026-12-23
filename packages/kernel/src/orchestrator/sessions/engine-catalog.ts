import {
  BACKEND_LABEL,
  type AbsPath,
  type BackendKind,
  type BackendModelList,
  type EngineCapabilities,
  type PermissionProfile,
  type QuotaSnapshot,
  type Seat,
  type SlashCommandItem,
} from '@swarmide/shared';
import type { KernelAdapter, SupplementalQuotaSource } from '../../adapters/types';
import { KernelError } from '../../errors';
import { listSlashCommands } from '../../worktree/workspace';
import { ALL_BACKENDS, type OrchestratorContext } from '../context';
import { readStoredPermissionSettings } from '../permission-settings';
import { labelQuotaAccounts } from './quota-accounts';

export function supportsNativeSandbox(adapter: KernelAdapter): boolean {
  return adapter.supportsNativeSandbox?.() ?? adapter.capabilities.sandbox === 'cli';
}

export class EngineCatalog {
  private readonly sandboxNoticed = new Set<BackendKind>();
  private probedCache: EngineCapabilities[] | null = null;
  private probeInFlight: Promise<EngineCapabilities[]> | null = null;

  constructor(private readonly ctx: OrchestratorContext) {}

  async probeBackends(): Promise<EngineCapabilities[]> {
    if (this.probedCache) return this.probedCache;
    if (this.probeInFlight) return this.probeInFlight;
    const run = Promise.all(
      ALL_BACKENDS.map(async (backend) => {
        const adapter = this.ctx.adapters[backend];
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            adapter.probe(),
            new Promise<EngineCapabilities>((resolve) => {
              timer = setTimeout(() => resolve(adapter.capabilities), 2500);
            }),
          ]);
        } catch {
          return adapter.capabilities;
        } finally {
          clearTimeout(timer);
        }
      }),
    ).then((caps) => {
      this.probedCache = caps;
      this.probeInFlight = null;
      return caps;
    });
    return (this.probeInFlight = run);
  }

  async refreshQuota(backend?: BackendKind): Promise<QuotaSnapshot[]> {
    const targets = backend ? [backend] : ALL_BACKENDS;
    const sources = new Set(
      Object.values(this.ctx.adapters).flatMap((adapter) => {
        const source = adapter.supplementalQuotaSource;
        return source?.backends.some((kind) => targets.includes(kind)) ? [source] : [];
      }),
    );
    const readSource = async (source: SupplementalQuotaSource): ReturnType<SupplementalQuotaSource['read']> => {
      try {
        return await source.read(this.ctx.now());
      } catch {
        return {};
      }
    };
    const supplemental = await Promise.all([...sources].map(readSource));
    return (
      await Promise.all(
        targets.map(async (kind) => {
          const adapter = this.ctx.adapters[kind];
          const cached = () => this.ctx.store.runtime.latestQuotas().filter((q) => q.backend === kind);
          try {
            const extra = supplemental.flatMap((quotas) => quotas[kind] ?? []);
            const read = await (adapter.refreshQuota ? adapter.refreshQuota(extra) : adapter.readQuota());
            if (!read.length) return cached();
            const snaps = labelQuotaAccounts(this.ctx.store, kind, read);
            this.ctx.store.runtime.replaceBackendQuotas(kind, snaps);
            for (const snapshot of snaps) this.ctx.emit('quota/updated', { snapshot });
            return snaps;
          } catch {
            return cached();
          }
        }),
      )
    ).flat();
  }

  async listModels(backend?: BackendKind): Promise<BackendModelList[]> {
    const targets = backend ? [backend] : ALL_BACKENDS;
    const lists = await Promise.all(
      targets.map(async (b): Promise<BackendModelList> => {
        try {
          return await this.ctx.adapters[b].listModels();
        } catch (err) {
          return { backend: b, models: [], fetchedAt: this.ctx.now(), error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
    for (const l of lists) {
      for (const m of l.models)
        if (m.windowTokens !== undefined)
          this.ctx.store.runtime.recordModelContextWindow(l.backend, m.modelId, m.windowTokens, 'metadata', l.fetchedAt);
    }
    return lists;
  }

  listSlashCommands(projectDir?: AbsPath | null, backend?: BackendKind): SlashCommandItem[] {
    const commands = listSlashCommands();
    const seen = new Set(commands.map((command) => command.name));
    for (const kind of backend ? [backend] : ALL_BACKENDS) {
      for (const command of this.ctx.adapters[kind]?.listSlashCommands?.(projectDir) ?? []) {
        if (!command.name || seen.has(command.name)) continue;
        seen.add(command.name);
        commands.push(command);
      }
    }
    return commands;
  }

  /**
   * Writable members always run inside the backend's native sandbox and never fall back to running without one;
   * the per-backend sandbox preference applies to the lead only. Adapters with `sandboxFallback === false` (Codex)
   * build the sandbox into the permission profile itself.
   */
  async wantSandbox(seat: Seat, permission: PermissionProfile): Promise<boolean> {
    const backend = seat.model.backend;
    const adapter = this.ctx.adapters[backend];
    if (permission !== 'auto_edit' || adapter.sandboxFallback === false) return false;
    const member = seat.role === 'member';
    if (!member && !readStoredPermissionSettings(this.ctx.store).sandboxFallback[backend]) return false;
    await this.probeBackends().catch(() => null);
    if (supportsNativeSandbox(adapter)) return true;
    if (member)
      throw new KernelError(
        'conflict',
        `${BACKEND_LABEL[backend]} 的沙箱在本机不可用，可写成员不能在沙箱外运行。请为 @${seat.handle} 换用其他后端。`,
      );
    const notice = adapter.sandboxFallback?.unavailableNotice;
    if (notice && !this.sandboxNoticed.has(backend)) {
      this.sandboxNoticed.add(backend);
      this.ctx.emit('kernel/notice', { level: 'warn', message: notice, taskId: seat.taskId });
    }
    return false;
  }
}
