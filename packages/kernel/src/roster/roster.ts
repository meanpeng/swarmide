import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AbsPath, BackendKind, BackendModelList, Effort, FieldRecord, FieldRecordId, FieldRecordListParams, RosterMirrorStatus, TalentCandidate,
} from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import { checkProfileText } from '../talent/guard';
import { candidateIdFromAnchor } from '../talent/keys';
import { hasMirrorDrift, isMirrorDirty, markMirrorDirty, mirrorStatus, stripManagedBlocks, writeRosterMirror } from '../talent/mirror';

export { candidateIdFromAnchor };

export interface ParsedFieldRecordLine {
  date: string; task: string; seatHandle: string; model: string; summary: string; rawLine: string;
}
export interface ParsedRoster { candidates: TalentCandidate[]; fieldRecords: ParsedFieldRecordLine[]; }
export interface FieldRecordAppendInput { date: string; taskTitle: string; seatHandle: string; modelLabel: string; summary: string; }

export function defaultRosterPath(): AbsPath {
  return process.env.SWARMIDE_ROSTER_PATH
    ? path.resolve(process.env.SWARMIDE_ROSTER_PATH)
    : path.join(os.homedir(), '.gemini/config/skills/hire-swarm/references/roster.md');
}

const VALID_EFFORTS: ReadonlySet<string> = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const parseEfforts = (cell: string): Effort[] =>
  cell.split(/[/,，\s]+/).map((s) => s.trim().toLowerCase()).filter((s): s is Effort => VALID_EFFORTS.has(s));

function inferBackendAndModel(name: string, howToHire: string): { backend: BackendKind; modelId: string } {
  const codex = howToHire.match(/codex-run\s+(?:.*?-m\s+)?([a-zA-Z0-9._/-]+)/);
  if (codex?.[1]) return { backend: 'codex', modelId: codex[1] };
  const add = howToHire.match(/model\s*:\s*["']([^"']+)["']/);
  if (add?.[1]) {
    const raw = add[1].replace(/-<[^>]+>$/, '').trim();
    if (/antigravity|agy/i.test(howToHire) || raw.startsWith('gemini-')) return { backend: 'antigravity', modelId: raw };
    if (raw.startsWith('claude-')) return { backend: 'claude-code', modelId: raw };
    if (raw.startsWith('gpt-')) return { backend: 'codex', modelId: raw };
    return { backend: 'antigravity', modelId: raw };
  }
  const lower = name.toLowerCase();
  const slug = lower.replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '');
  if (lower.includes('gpt') || /codex/i.test(howToHire)) return { backend: 'codex', modelId: slug };
  if (lower.includes('claude')) return { backend: /antigravity/i.test(howToHire) ? 'antigravity' : 'claude-code', modelId: slug };
  return { backend: 'antigravity', modelId: slug || 'unknown' };
}

function splitMarkdownRow(line: string): string[] | null {
  const t = line.trim();
  if (!t.startsWith('|') || !t.endsWith('|')) return null;
  const inner = t.slice(1, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && inner[i + 1] === '|') { cur += '|'; i++; }
    else if (inner[i] === '|') { cells.push(cur.trim()); cur = ''; }
    else cur += inner[i];
  }
  cells.push(cur.trim());
  return cells;
}

export function parseRosterMarkdown(rawMarkdown: string): ParsedRoster {
  const candidates: TalentCandidate[] = [];
  const fieldRecords: ParsedFieldRecordLine[] = [];
  let inTable = false, sawSep = false, inRecords = false;
  // Kernel-managed blocks are a rendering of SQLite, never an input.
  const markdown = stripManagedBlocks(rawMarkdown);

  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^##\s+实测记录/.test(trimmed)) { inRecords = true; inTable = false; continue; }
    if (/^##\s+/.test(trimmed)) { inRecords = false; inTable = false; continue; }

    if (inRecords) {
      if (trimmed.startsWith('- ')) {
        const parts = trimmed.slice(2).trim().split('|').map((p) => p.trim());
        if (parts.length >= 5) {
          fieldRecords.push({ date: parts[0]!, task: parts[1]!, seatHandle: parts[2]!, model: parts[3]!, summary: parts.slice(4).join(' | '), rawLine: line });
        }
      }
      continue;
    }

    const cells = splitMarkdownRow(line);
    if (!cells) { if (sawSep) inTable = false; continue; }
    if (!inTable) {
      if (cells.length >= 5 && /候选人|candidate|model/i.test(cells[0]!)) { inTable = true; sawSep = false; }
      continue;
    }
    if (!sawSep && cells.every((c) => /^:?-{2,}:?$/.test(c.trim()))) { sawSep = true; continue; }
    if (sawSep && cells.length >= 5 && cells[0]) {
      const [name, howToHire, effortCell, strengths, weaknesses] = cells;
      const { backend, modelId } = inferBackendAndModel(name, howToHire ?? '');
      const efforts = parseEfforts(effortCell ?? '');
      const effort: Effort | null = efforts.includes('high') ? 'high' : efforts.includes('medium') ? 'medium' : efforts[0] ?? null;
      const anchor = `${name}|${backend}|${modelId}`;
      candidates.push({
        id: candidateIdFromAnchor(anchor), name, model: { backend, modelId, effort },
        strengths: strengths ?? '', weaknesses: weaknesses ?? '', available: true, rosterAnchor: anchor,
      });
    }
  }
  return { candidates, fieldRecords };
}

function modelMatchesLive(c: TalentCandidate, liveIds: string[]): boolean {
  const target = c.model.modelId.toLowerCase();
  return liveIds.some((raw) => {
    const live = raw.toLowerCase();
    if (live === target || live.startsWith(`${target}-`)) return true;
    if (c.model.backend === 'claude-code') {
      for (const alias of ['sonnet', 'opus', 'haiku']) {
        if ((live === alias && target.includes(alias)) || (target === alias && live.includes(alias))) return true;
      }
    }
    return false;
  });
}

export function mergeLiveModels(candidates: TalentCandidate[], liveLists: BackendModelList[]): TalentCandidate[] {
  const byBackend = new Map(liveLists.map((l) => [l.backend, l]));
  return candidates.map((c) => {
    const live = byBackend.get(c.model.backend);
    return !live || live.error !== null || live.models.length === 0
      ? c
      : { ...c, available: modelMatchesLive(c, live.models.map((m) => m.modelId)) };
  });
}

const sanitizePipe = (s: string) => s.replace(/\r?\n/g, ' ').replace(/\|/g, '｜').trim();
export const formatFieldRecordLine = (e: FieldRecordAppendInput): string =>
  `- ${sanitizePipe(e.date)} | ${sanitizePipe(e.taskTitle)} | ${sanitizePipe(e.seatHandle)} | ${sanitizePipe(e.modelLabel)} | ${sanitizePipe(e.summary)}`;

export function appendFieldRecordToFile(filePath: AbsPath, entry: FieldRecordAppendInput): string {
  const newLine = formatFieldRecordLine(entry);
  const original = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '# 人才库\n\n## 实测记录\n';
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const heading = original.match(/^##\s+实测记录[^\r\n]*$/m);
  let updated: string;
  if (!heading || heading.index === undefined) {
    const sep = original.length === 0 || original.endsWith('\n') ? '' : eol;
    const blank = original.endsWith(`${eol}${eol}`) || original.length === 0 ? '' : eol;
    updated = `${original}${sep}${blank}## 实测记录${eol}${eol}${newLine}${eol}`;
  } else {
    const start = heading.index + heading[0].length;
    const next = original.slice(start).match(/\r?\n##\s+/);
    if (next && next.index !== undefined) {
      const pos = start + next.index;
      const before = original.slice(0, pos);
      updated = `${before}${before.endsWith('\n') ? '' : eol}${newLine}${eol}${original.slice(pos)}`;
    } else {
      updated = `${original}${original.endsWith('\n') ? '' : eol}${newLine}${eol}`;
    }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, updated, 'utf8');
  fs.renameSync(tmp, filePath);
  return newLine;
}

export class RosterSync {
  private readonly now: () => number;
  private flushing = false;
  private flushAgain = false;
  constructor(private readonly store: Store, private readonly opts: { rosterPath?: AbsPath; now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
  }
  get filePath(): AbsPath { return this.opts.rosterPath ?? defaultRosterPath(); }

  /** Explicit one-way import of candidate definitions from roster.md into SQLite (never called on read paths). */
  syncFromFile(liveLists: BackendModelList[] = []): TalentCandidate[] {
    const source = fs.existsSync(this.filePath)
      ? parseRosterMarkdown(fs.readFileSync(this.filePath, 'utf8')).candidates
      : liveLists.length > 0 ? this.store.talent.candidates() : null;
    if (source) {
      const merged = mergeLiveModels(source, liveLists);
      this.store.tx(() => { for (const c of merged) this.store.talent.upsertCandidate(c); });
    }
    return this.store.talent.candidates();
  }

  /** Update candidate availability flags from live CLI model lists without touching roster.md. */
  refreshLiveAvailability(liveLists: BackendModelList[]): TalentCandidate[] {
    if (liveLists.length === 0) return this.store.talent.candidates();
    const existing = this.store.talent.candidates();
    if (existing.length === 0) return existing;
    const merged = mergeLiveModels(existing, liveLists);
    this.store.tx(() => {
      for (const c of merged) this.store.talent.setCandidateAvailable(c.id, c.available);
    });
    return this.store.talent.candidates();
  }

  /**
   * Read-side isolation: only confirmed records by default (drafts / ignored / revoked never leak).
   */
  listFieldRecords(params: FieldRecordListParams = {}): FieldRecord[] {
    const status = params.status ?? 'confirmed';
    return this.store.talent.fieldRecordsFiltered({ status, taskId: params.taskId, profileKey: params.profileKey })
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** SQLite first; the roster.md mirror is refreshed only after the transaction committed. */
  confirmFieldRecord(
    id: FieldRecordId,
    edits?: Partial<Pick<FieldRecord, 'summary'>>,
    inTx?: (updated: FieldRecord, now: number) => void,
  ): FieldRecord {
    const now = this.now();
    const rec = this.store.tx(() => {
      const existing = this.store.talent.fieldRecord(id);
      if (!existing) throw new KernelError('not_found', `field record ${id} not found`);
      if (existing.status === 'revoked' || existing.status === 'ignored') throw new KernelError('conflict', `实测记录已${existing.status === 'revoked' ? '撤销' : '忽略'}，不能再确认`);
      const task = existing.taskId ? this.store.tasks.getTask(existing.taskId) : null;
      // Always validate the final published summary (catches unvalidated legacy drafts even when no edits are passed).
      const rawSummary = edits?.summary !== undefined ? edits.summary : existing.summary;
      const summary = checkProfileText(rawSummary, 160, '实测摘要', { projectDirs: [task?.projectDir] });
      this.store.talent.updateFieldRecord(id, { summary, status: 'confirmed', decidedAt: existing.status === 'confirmed' ? undefined : now });
      this.markMirrorDirty();
      const updated = this.store.talent.fieldRecord(id)!;
      inTx?.(updated, now);
      return updated;
    });
    this.flushMirror();
    return rec;
  }

  /** Call inside the same transaction as the SQLite change; `flushMirror` after commit renders it. */
  markMirrorDirty(): void { markMirrorDirty(this.store, this.filePath, this.now()); }

  /**
   * Serialized, coalescing renderer: a flush requested while one is running re-renders once more afterwards.
   * File errors keep the dirty flag so the next operation (or startup) retries; the database is never rolled back.
   */
  flushMirror(opts: { force?: boolean } = {}): RosterMirrorStatus {
    if (this.flushing) { this.flushAgain = true; return mirrorStatus(this.store, this.filePath); }
    this.flushing = true;
    try {
      let status: RosterMirrorStatus;
      do {
        this.flushAgain = false;
        try { status = writeRosterMirror(this.store, this.filePath, this.now(), opts); }
        catch (err) {
          markMirrorDirty(this.store, this.filePath, this.now());
          status = { path: this.filePath, state: 'dirty', conflictDetectedAt: null, message: err instanceof Error ? err.message : String(err) };
        }
      } while (this.flushAgain);
      return status;
    } finally { this.flushing = false; }
  }

  flushMirrorIfDirty(): RosterMirrorStatus {
    return isMirrorDirty(this.store, this.filePath) ? this.flushMirror() : this.mirrorStatus();
  }

  /**
   * Flushes when dirty OR when time-dependent rendering (e.g. 90-day claim staleness) has drifted from the last render,
   * while always respecting existing or newly detected hand-edit conflicts.
   */
  flushMirrorIfNeeded(): RosterMirrorStatus {
    const cur = this.mirrorStatus();
    if (cur.state === 'conflict') return cur;
    if (cur.state === 'dirty' || hasMirrorDrift(this.store, this.filePath, this.now())) return this.flushMirror();
    return cur;
  }

  mirrorStatus(): RosterMirrorStatus { return mirrorStatus(this.store, this.filePath); }
}
