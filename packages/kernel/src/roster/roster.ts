import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AbsPath, BackendKind, BackendModelList, CandidateId, Effort, FieldRecord, FieldRecordId, SeatId, TalentCandidate, TaskId,
} from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import { newId, sha256 } from '../util/ids';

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

export const candidateIdFromAnchor = (anchor: string): CandidateId => `cand_${sha256(anchor).slice(0, 12)}` as CandidateId;

export function parseRosterMarkdown(markdown: string): ParsedRoster {
  const candidates: TalentCandidate[] = [];
  const fieldRecords: ParsedFieldRecordLine[] = [];
  let inTable = false, sawSep = false, inRecords = false;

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

const formatYmd = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export class RosterSync {
  private readonly now: () => number;
  constructor(private readonly store: Store, private readonly opts: { rosterPath?: AbsPath; now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
  }
  get filePath(): AbsPath { return this.opts.rosterPath ?? defaultRosterPath(); }

  syncFromFile(liveLists: BackendModelList[] = []): TalentCandidate[] {
    const source = fs.existsSync(this.filePath)
      ? parseRosterMarkdown(fs.readFileSync(this.filePath, 'utf8')).candidates
      : liveLists.length > 0 ? this.store.candidates() : null;
    if (source) {
      const merged = mergeLiveModels(source, liveLists);
      this.store.tx(() => { for (const c of merged) this.store.upsertCandidate(c); });
    }
    return this.store.candidates();
  }

  listFieldRecords(): FieldRecord[] {
    const dbRecords = this.store.fieldRecords();
    const out: FieldRecord[] = [...dbRecords];
    const seen = new Set(dbRecords.map((r) => `${r.seatHandle}|${r.summary.trim()}`));
    if (fs.existsSync(this.filePath)) {
      const candidates = this.store.candidates();
      for (const line of parseRosterMarkdown(fs.readFileSync(this.filePath, 'utf8')).fieldRecords) {
        const key = `${line.seatHandle}|${line.summary.trim()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const lm = line.model.toLowerCase();
        const matched = candidates.find((c) => {
          const id = c.model.modelId.toLowerCase();
          return lm.includes(id) || id.includes(lm) || lm.includes(c.name.toLowerCase());
        });
        const ts = Date.parse(`${line.date}T00:00:00Z`);
        out.push({
          id: `fr_roster_${sha256(`${line.date}|${line.task}|${line.seatHandle}|${line.model}|${line.summary}`).slice(0, 12)}` as FieldRecordId,
          candidateId: (matched?.id ?? `cand_roster_${line.model}`) as CandidateId,
          taskId: null, seatHandle: `${line.seatHandle} · ${line.task}`, summary: line.summary,
          metrics: { reviewRounds: null, blockersRaised: null, blockersUpheld: null, wallMinutes: null, outputTokens: null },
          confirmedByUser: true, createdAt: Number.isFinite(ts) ? ts : 0,
        });
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  draftFieldRecord(taskId: TaskId, seatId: SeatId, summary: string): FieldRecord {
    if (!this.store.getTask(taskId)) throw new KernelError('not_found', `task ${taskId} not found`);
    const seat = this.store.getSeat(taskId, seatId);
    if (!seat) throw new KernelError('not_found', `seat ${seatId} not found in task ${taskId}`);
    let candidateId = seat.candidateId;
    if (!candidateId) {
      const existing = this.store.candidates().find((c) =>
        c.model.backend === seat.model.backend && (c.model.modelId === seat.model.modelId || seat.model.modelId.startsWith(`${c.model.modelId}-`)));
      if (existing) candidateId = existing.id;
      else {
        candidateId = candidateIdFromAnchor(`${seat.model.modelId}|${seat.model.backend}|${seat.model.modelId}`);
        this.store.upsertCandidate({ id: candidateId, name: seat.model.modelId, model: seat.model, strengths: '', weaknesses: '', available: true, rosterAnchor: null });
      }
    }
    const now = this.now();
    const assignments = this.store.assignmentsOf(taskId, seatId);
    const verdicts = this.store.verdictsByChecker(taskId, seatId);
    const blockersRaised = verdicts.length > 0 ? verdicts.reduce((acc, v) => acc + v.blockers.length, 0) : null;
    const record: FieldRecord = {
      id: newId('fr') as FieldRecordId, candidateId, taskId, seatHandle: seat.handle, summary: summary.trim(),
      metrics: {
        reviewRounds: assignments.length > 0 ? Math.max(...assignments.map((a) => a.reviewRound)) : null,
        blockersRaised, blockersUpheld: blockersRaised,
        wallMinutes: Math.max(0, Math.round(((now - seat.createdAt) / 60_000) * 10) / 10),
        outputTokens: this.store.outputTokensOfSeat(taskId, seatId),
      },
      confirmedByUser: false, createdAt: now,
    };
    this.store.insertFieldRecord(record);
    return record;
  }

  confirmFieldRecord(id: FieldRecordId, edits?: Partial<Pick<FieldRecord, 'summary'>>): FieldRecord {
    const existing = this.store.fieldRecord(id);
    if (!existing) throw new KernelError('not_found', `field record ${id} not found`);
    const summary = edits?.summary !== undefined ? edits.summary.trim() : existing.summary;
    if (!existing.confirmedByUser) {
      const c = this.store.candidate(existing.candidateId);
      const task = existing.taskId ? this.store.getTask(existing.taskId) : null;
      const modelLabel = c ? (c.model.effort ? `${c.model.modelId}（${c.model.effort}）` : c.model.modelId) : existing.candidateId;
      appendFieldRecordToFile(this.filePath, {
        date: formatYmd(existing.createdAt), taskTitle: task?.title ?? existing.taskId ?? '未命名任务',
        seatHandle: existing.seatHandle, modelLabel, summary,
      });
    }
    this.store.updateFieldRecord(id, { summary, confirmedByUser: true });
    return this.store.fieldRecord(id)!;
  }
}
