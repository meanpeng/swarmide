import type { ToolStatus, TurnId } from '@swarmide/shared';

/** What the adapter emits for one `tool_call_update`: a status (+ error), or nothing. */
export type AgyExecVerdict = { status: ToolStatus; error?: string } | null;

interface ExecCall {
  turn: TurnId;
  done: boolean;
  held: string | undefined | null;
}

const RETIRED_CAP = 256;

/** The integer `exit_code` of agy's structured command result (`{ output, exit_code }`), or null when it carries none. */
function commandExitCode(raw: unknown): number | null {
  let v = raw;
  if (typeof v === 'string' && v.trimStart().startsWith('{')) {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  const code = v && typeof v === 'object' && !Array.isArray(v) ? (v as { exit_code?: unknown }).exit_code : undefined;
  return typeof code === 'number' && Number.isInteger(code) ? code : null;
}

/**
 * Terminal status of agy `execute` tool calls. agy reports a finished command as `completed` whatever it exited with;
 * the structured `exit_code` decides. Each call belongs to the turn that started it and ends at most once:
 * - nonzero exit -> `failed`, zero -> `completed`;
 * - `completed` without an exit code is held as `in_progress` until an exit-coded frame or the end of its turn,
 *   where it is released as agy reported it (`completed`);
 * - repeated terminal frames, and any frame for a call of an ended turn, are dropped, so a late result never lands in
 *   a later turn. The ended turn keeps whatever it recorded.
 * A call agy never announced with `tool_call` in this turn has no owner: its terminal frame carrying an exit code is
 * a command result of an earlier turn (also past the tombstone cap) and is dropped. agy announces every command
 * (no update-only tool in 630 recorded agy tool steps); other unannounced updates pass through unchanged.
 */
export class AgyExecCalls {
  private readonly open = new Map<string, ExecCall>();
  private readonly retired = new Set<string>();
  /** Other tool calls announced in the running turn: their updates pass through untouched. */
  private readonly announced = new Set<string>();

  started(id: string, turn: TurnId | null, execute: boolean): void {
    if (!turn) return;
    if (!execute) this.announced.add(id);
    else if (!this.retired.has(id) && !this.open.has(id)) this.open.set(id, { turn, done: false, held: null });
  }

  /** `out` is the update's raw output as text, if any. Returns null when the frame must not be emitted. */
  update(id: string, native: ToolStatus, rawOutput: unknown, out: string | undefined, turn: TurnId | null): AgyExecVerdict {
    if (this.retired.has(id)) return null;
    const c = this.open.get(id);
    if (!c) {
      const orphanResult =
        !this.announced.has(id) && (native === 'completed' || native === 'failed') && commandExitCode(rawOutput) !== null;
      return orphanResult ? null : { status: native };
    }
    if (c.turn !== turn || c.done) return null;
    if (native === 'failed') {
      c.done = true;
      return { status: 'failed' };
    }
    if (native !== 'completed') return { status: native };
    const exit = commandExitCode(rawOutput);
    if (exit === null) {
      c.held = out;
      return { status: 'in_progress' };
    }
    c.done = true;
    return exit === 0 ? { status: 'completed' } : { status: 'failed', error: `exit ${exit}` };
  }

  /** Ends `turn`: returns held completions to release, and retires its calls. */
  endTurn(turn: TurnId): Array<{ id: string; output: string | undefined }> {
    const release: Array<{ id: string; output: string | undefined }> = [];
    this.announced.clear();
    for (const [id, c] of this.open) {
      if (c.turn !== turn) continue;
      if (!c.done && c.held !== null) release.push({ id, output: c.held });
      this.open.delete(id);
      this.retired.add(id);
    }
    for (const id of this.retired) {
      if (this.retired.size <= RETIRED_CAP) break;
      this.retired.delete(id);
    }
    return release;
  }
}
