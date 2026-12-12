import fs from 'node:fs/promises';
import path from 'node:path';
import type { Seat, TurnFileChange, TurnFiles } from '@swarmide/shared';
import { checkpointRef, isLocalCredentialPath } from '../../worktree/checkpoints';
import { gitExec } from '../../worktree/git';
import type { OrchestratorContext } from '../context';
import type { ActiveTurnState } from '../ports';

/** Upper bound for each git probe and for the whole end-of-turn observation. */
const PROBE_TIMEOUT_MS = 3_000;
const MAX_UNTRACKED_FILES = 500;
const MAX_COUNTED_BYTES = 1024 * 1024;

interface Observable {
  dir: string;
  beforeRef: string;
  afterRef: string;
}

class ProbeTimeout extends Error {}

const withDeadline = <T>(work: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProbeTimeout()), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
};

async function listUntracked(dir: string): Promise<Set<string>> {
  const r = await gitExec(dir, ['ls-files', '--others', '--exclude-standard', '-z'], PROBE_TIMEOUT_MS);
  if (r.code !== 0) throw new Error('git ls-files failed');
  return new Set(r.stdout.split('\0').filter((rel) => rel && !isLocalCredentialPath(rel)));
}

async function fileStamp(file: string): Promise<string | null> {
  const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  return stat && `${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

async function untrackedBaseline(dir: string): Promise<Map<string, string | null>> {
  const baseline = new Map<string, string | null>();
  for (const rel of await listUntracked(dir)) baseline.set(rel, await fileStamp(path.join(dir, rel)));
  return baseline;
}

async function countLines(file: string): Promise<number> {
  const stat = await fs.lstat(file).catch(() => null);
  if (!stat?.isFile() || stat.size > MAX_COUNTED_BYTES) return 0;
  const buf = await fs.readFile(file);
  if (buf.subarray(0, 8192).includes(0)) return 0;
  if (buf.length === 0) return 0;
  let lines = 0;
  for (const byte of buf) if (byte === 10) lines++;
  return buf[buf.length - 1] === 10 ? lines : lines + 1;
}

function parseNumstat(raw: string): TurnFileChange[] {
  const out: TurnFileChange[] = [];
  for (const entry of raw.split('\0')) {
    const m = /^(-|\d+)\t(-|\d+)\t(.+)$/s.exec(entry);
    if (!m) continue;
    out.push({ path: m[3]!, additions: m[1] === '-' ? 0 : Number(m[1]), deletions: m[2] === '-' ? 0 : Number(m[2]) });
  }
  return out;
}

/**
 * Observes which files a turn changed, or says explicitly why it cannot (contract v5 `TurnFiles`).
 * - Isolated worktrees: tracked changes between the turn's before/after checkpoints, plus untracked files
 *   that appeared during the turn (credential paths excluded, time-capped).
 * - Lead turns in the user's own directory are never diffed: the user's own edits would be blamed on the lead.
 */
export class TurnFileObserver {
  private readonly baselines = new WeakMap<ActiveTurnState, Map<string, string | null>>();

  constructor(private readonly ctx: OrchestratorContext) {}

  private observable(turn: ActiveTurnState, seat: Seat): Observable | TurnFiles {
    const { store } = this.ctx;
    const task = store.tasks.getTask(turn.taskId);
    const ext = store.tasks.taskExt(turn.taskId);
    if (!task?.projectDir || ext.nonGit) return { status: 'unavailable', reason: 'non_git' };
    if (seat.role === 'member' && seat.access === 'read') return { status: 'observed', items: [] };
    const marker = turn.checkpoint;
    if (!marker) return { status: 'unavailable', reason: seat.role === 'lead' ? 'user_workdir' : 'no_checkpoint' };
    if (marker.scope === 'task') {
      const integration = store.runtime.worktree(turn.taskId, null);
      const cwd = store.runtime.getSession(turn.sessionId)?.cwd;
      if (!integration || cwd !== integration.path) return { status: 'unavailable', reason: 'user_workdir' };
      const snaps = (marker as { taskSnapshots?: { before?: { integration?: unknown }; after?: { integration?: unknown } } }).taskSnapshots;
      if (!snaps?.before?.integration || !snaps.after?.integration) return { status: 'unavailable', reason: 'no_checkpoint' };
      return {
        dir: integration.path,
        beforeRef: checkpointRef(turn.taskId, seat.id, turn.kernelTurnId, 'before'),
        afterRef: checkpointRef(turn.taskId, seat.id, turn.kernelTurnId, 'after'),
      };
    }
    const wt = store.runtime.worktree(turn.taskId, seat.id);
    if (!wt || !marker.before || !marker.after) return { status: 'unavailable', reason: 'no_checkpoint' };
    return {
      dir: wt.path,
      beforeRef: checkpointRef(turn.taskId, seat.id, turn.kernelTurnId, 'before'),
      afterRef: checkpointRef(turn.taskId, seat.id, turn.kernelTurnId, 'after'),
    };
  }

  private workdirOf(turn: ActiveTurnState, seat: Seat): string | null {
    const { store } = this.ctx;
    if (turn.checkpoint?.scope === 'task') {
      const integration = store.runtime.worktree(turn.taskId, null);
      return integration && store.runtime.getSession(turn.sessionId)?.cwd === integration.path ? integration.path : null;
    }
    return store.runtime.worktree(turn.taskId, seat.id)?.path ?? null;
  }

  /** Records metadata for existing untracked files without reading their contents. */
  async recordBaseline(turn: ActiveTurnState, seat: Seat): Promise<void> {
    const dir = turn.checkpoint ? this.workdirOf(turn, seat) : null;
    if (!dir) return;
    try {
      this.baselines.set(turn, await withDeadline(untrackedBaseline(dir), PROBE_TIMEOUT_MS));
    } catch {
      this.baselines.delete(turn);
    }
  }

  /**
   * Called after the after-checkpoint, before the atomic turn-end transaction. Never rejects.
   * Returns synchronously when nothing is observable, so dialogue-only turns still finish synchronously.
   */
  observe(turn: ActiveTurnState, seat: Seat): TurnFiles | Promise<TurnFiles> {
    const target = this.observable(turn, seat);
    if ('status' in target) return target;
    return withDeadline(this.diff(turn, target), PROBE_TIMEOUT_MS).catch((err: unknown): TurnFiles => ({
      status: 'unavailable',
      reason: err instanceof ProbeTimeout ? 'timeout' : 'no_checkpoint',
    }));
  }

  private async diff(turn: ActiveTurnState, { dir, beforeRef, afterRef }: Observable): Promise<TurnFiles> {
    const tracked = await gitExec(
      dir,
      ['diff', '--numstat', '-z', '--no-renames', `${beforeRef}^{tree}`, `${afterRef}^{tree}`],
      PROBE_TIMEOUT_MS,
    );
    if (tracked.code !== 0) return { status: 'unavailable', reason: 'no_checkpoint' };
    const baseline = this.baselines.get(turn);
    if (!baseline) return { status: 'unavailable', reason: 'timeout' };
    for (const [rel, before] of baseline) {
      if (before === null || (await fileStamp(path.join(dir, rel))) !== before) {
        return { status: 'unavailable', reason: 'untracked_changed' };
      }
    }
    // A pre-existing untracked file can enter the checkpoint tree when staged, with no content change.
    const items = parseNumstat(tracked.stdout).filter((f) => !baseline.has(f.path) && !isLocalCredentialPath(f.path));
    const added = [...(await listUntracked(dir))].filter((rel) => !baseline.has(rel));
    if (added.length > MAX_UNTRACKED_FILES) return { status: 'unavailable', reason: 'timeout' };
    for (const rel of added.sort()) {
      items.push({ path: rel, additions: await countLines(path.join(dir, rel)), deletions: 0, untracked: true });
    }
    return { status: 'observed', items };
  }
}
