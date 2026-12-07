import fs from 'node:fs';
import path from 'node:path';
import { PROFILE_CLAIM_KIND_LABEL, ROLE_CATEGORY_LABEL, type FieldRecordId, type RosterMirrorStatus } from '@swarmide/shared';
import type { Store } from '../db/store';
import { sha256 } from '../util/ids';
import { buildProfileSummary, knownProfileKeys } from './profiles';

export const MANAGED = {
  profiles: { start: '<!-- swarmide:managed:profiles:start -->', end: '<!-- swarmide:managed:profiles:end -->' },
  records: { start: '<!-- swarmide:managed:records:start -->', end: '<!-- swarmide:managed:records:end -->' },
} as const;

type BlockName = keyof typeof MANAGED;
interface FoundBlock { start: number; end: number; inner: string }

const metaKey = (filePath: string, kind: 'sha' | 'conflict' | 'dirty') => `roster_mirror_${kind}:${sha256(path.resolve(filePath)).slice(0, 16)}`;
const normalize = (s: string) => s.replace(/\r\n/g, '\n');
const hashBlocks = (profiles: string, records: string) => sha256(`${normalize(profiles)}\u0000${normalize(records)}`);

interface StoredMirrorHashes {
  combined: string;
  profilesSha: string | null;
  recordsText: string | null;
}

function readStoredHashes(store: Store, filePath: string): StoredMirrorHashes | null {
  const raw = store.getMeta(metaKey(filePath, 'sha'));
  if (!raw) return null;
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as { combined?: string; profilesSha?: string; recordsText?: string };
      if (typeof parsed.combined === 'string') {
        return { combined: parsed.combined, profilesSha: parsed.profilesSha ?? null, recordsText: typeof parsed.recordsText === 'string' ? parsed.recordsText : null };
      }
    } catch { /* fall back to legacy plain sha */ }
  }
  return { combined: raw, profilesSha: null, recordsText: null };
}

function writeStoredHashes(store: Store, filePath: string, profiles: string, records: string): void {
  const value: StoredMirrorHashes = { combined: hashBlocks(profiles, records), profilesSha: sha256(normalize(profiles)), recordsText: normalize(records) };
  store.setMeta(metaKey(filePath, 'sha'), JSON.stringify(value));
}

function findBlock(text: string, name: BlockName): FoundBlock | null {
  const { start, end } = MANAGED[name];
  const s = text.indexOf(start);
  if (s < 0) return null;
  const e = text.indexOf(end, s + start.length);
  if (e < 0) return null;
  return { start: s, end: e + end.length, inner: text.slice(s + start.length, e) };
}

/** Line ranges covered by managed blocks; the legacy parser skips them. */
export function stripManagedBlocks(text: string): string {
  let out = text;
  for (const name of ['profiles', 'records'] as const) {
    const b = findBlock(out, name);
    if (b) out = `${out.slice(0, b.start)}${out.slice(b.end)}`;
  }
  return out;
}

const fmtDate = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const clean = (s: string) => s.replace(/\r?\n/g, ' ').replace(/\|/g, '｜').replace(/<!--|-->/g, '').trim();

export function renderManagedBlocks(store: Store, now: number, eol = '\n'): { profiles: string; records: string; hasData: boolean } {
  const keys = knownProfileKeys(store);
  const candidates = store.talent.candidates();
  const p: string[] = ['', '## 模型实测画像（SwarmIDE 内核托管区块，请勿手改；修改请在应用内操作）', ''];
  let hasData = false;
  for (const key of keys) {
    const s = buildProfileSummary(store, key, now, candidates);
    if (s.totals.records === 0 && s.claims.every((c) => c.status === 'archived')) continue;
    hasData = true;
    p.push(`### ${key}`);
    p.push(`- 实测：${s.totals.records} 条 / ${s.totals.distinctTasks} 个任务 / ${s.totals.distinctProjects} 个项目${s.totals.mixedExcluded ? `（${s.totals.mixedExcluded} 条因中途换模型或历史归属不计入比率）` : ''}`);
    for (const sl of s.slices) {
      const bits = [`${ROLE_CATEGORY_LABEL[sl.roleCategory]}${sl.effort ? `@${sl.effort}` : ''} ${sl.records} 条`];
      if (sl.reworkDeliveries) bits.push(`一次通过 ${sl.firstPassDeliveries}/${sl.reworkDeliveries}`, `质量返工 ${sl.qualityReworkRounds} 轮`);
      if (sl.blockersRaised) {
        const denom = sl.blockersRaised - sl.blockersWaived;
        bits.push(denom > 0
          ? `阻断成立 ${sl.blockersUpheld}/${denom}${sl.blockersWaived ? `（豁免 ${sl.blockersWaived} 单列）` : ''}`
          : `阻断豁免 ${sl.blockersWaived} 单列`);
      }
      if (sl.activeWorkMinutes !== null) bits.push(`有效工时 ${sl.activeWorkMinutes} 分钟`);
      p.push(`- ${bits.join('，')}`);
    }
    for (const c of s.claims.filter((x) => x.status !== 'archived')) {
      const status = c.status === 'stable' ? '稳定' : c.status === 'stale' ? '陈旧' : '观察';
      p.push(`- ${PROFILE_CLAIM_KIND_LABEL[c.kind]}：${clean(c.text)}（${status}${c.scopeNote ? `·${c.scopeNote}` : ''}·${c.distinctTasks} 个任务）`);
    }
    p.push('');
  }
  if (!hasData) p.push('（暂无已确认的实测画像）', '');

  const r: string[] = ['', '## 模型实测记录（SwarmIDE 内核托管区块，请勿手改）', ''];
  const records = store.talent.fieldRecordsFiltered({ status: 'confirmed' }).filter((x) => x.profileKey);
  for (const rec of records) {
    hasData = true;
    const model = `${rec.modelId ?? rec.profileKey}${rec.effort ? `（${rec.effort}）` : ''}`;
    const flag = rec.attributionQuality === 'mixed_switch' ? '［中途换模型］' : '';
    r.push(`- ${fmtDate(rec.decidedAt ?? rec.createdAt)} | ${clean(rec.taskLabel ?? '任务')} | ${clean(model)} | ${clean(rec.summary)}${flag} <!-- fr:${rec.id} -->`);
  }
  if (!records.length) r.push('（暂无）');
  r.push('');
  return { profiles: p.join(eol), records: r.join(eol), hasData };
}

export interface MirrorWriteOptions {
  /** Ignore the sha256 guard (user chose overwrite). */
  force?: boolean;
}

/**
 * Renders the two managed blocks from SQLite and atomically replaces them in roster.md.
 * Everything outside the markers (candidate table, ## 来源, free notes) is preserved byte-for-byte.
 * If the managed blocks were edited by hand since our last render, the write is aborted and a conflict is recorded.
 */
export function writeRosterMirror(store: Store, filePath: string, now: number, opts: MirrorWriteOptions = {}): RosterMirrorStatus {
  const original = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const rendered = renderManagedBlocks(store, now, eol);
  const foundP = findBlock(original, 'profiles');
  const foundR = findBlock(original, 'records');
  const stored = readStoredHashes(store, filePath);
  const lastSha = stored?.combined ?? null;

  if (!opts.force) {
    const present = Boolean(foundP && foundR);
    const partial = Boolean(foundP) !== Boolean(foundR);
    // No render baseline in this database (fresh DB or offline migration): adopt the file when its records
    // block carries nothing that an import could add — otherwise a stale render would look hand-edited.
    const adoptable = present && lastSha === null && recordsAddNothing(foundR!.inner, rendered.records);
    const tampered = present ? hashBlocks(foundP!.inner, foundR!.inner) !== lastSha && !adoptable : lastSha !== null;
    const alreadyCurrent = present && hashBlocks(foundP!.inner, foundR!.inner) === hashBlocks(rendered.profiles, rendered.records);
    if ((partial || tampered) && !alreadyCurrent) {
      return recordMirrorConflict(store, filePath, now, partial || !present
        ? 'roster.md 的内核托管区块被删除或不完整，已暂停覆盖；可在应用内选择覆盖或导入。'
        : 'roster.md 的内核托管区块在上次渲染后被手工修改，已暂停覆盖；可在应用内选择覆盖或导入。');
    }
  }
  if (!foundP && !foundR && !rendered.hasData && !opts.force) {
    clearMirrorFlags(store, filePath);
    return mirrorStatus(store, filePath);
  }

  const blockP = `${MANAGED.profiles.start}${rendered.profiles}${MANAGED.profiles.end}`;
  const blockR = `${MANAGED.records.start}${rendered.records}${MANAGED.records.end}`;
  let updated: string;
  if (foundP && foundR) {
    const parts = [{ b: foundP, text: blockP }, { b: foundR, text: blockR }].sort((a, b) => a.b.start - b.b.start);
    updated = `${original.slice(0, parts[0]!.b.start)}${parts[0]!.text}${original.slice(parts[0]!.b.end, parts[1]!.b.start)}${parts[1]!.text}${original.slice(parts[1]!.b.end)}`;
  } else {
    let base = original;
    for (const b of [foundR, foundP].filter((x): x is FoundBlock => x !== null).sort((a, c) => c.start - a.start)) base = `${base.slice(0, b.start)}${base.slice(b.end)}`;
    const head = base.length === 0 ? `# 人才库${eol}` : base.endsWith('\n') ? base : `${base}${eol}`;
    updated = `${head}${eol}${blockP}${eol}${eol}${blockR}${eol}`;
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, updated, 'utf8');
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  writeStoredHashes(store, filePath, rendered.profiles, rendered.records);
  clearMirrorFlags(store, filePath);
  return mirrorStatus(store, filePath);
}

function clearMirrorFlags(store: Store, filePath: string): void {
  store.talent.clearRosterMirrorFlags(metaKey(filePath, 'conflict'), metaKey(filePath, 'dirty'));
}

export function markMirrorDirty(store: Store, filePath: string, now: number): void {
  store.setMeta(metaKey(filePath, 'dirty'), String(now));
}

export function isMirrorDirty(store: Store, filePath: string): boolean {
  return store.getMeta(metaKey(filePath, 'dirty')) !== null;
}

/** True when the current rendering (including time-based 90-day staleness) differs from the last written mirror. */
export function hasMirrorDrift(store: Store, filePath: string, now: number): boolean {
  const stored = readStoredHashes(store, filePath);
  if (!stored) return false;
  const rendered = renderManagedBlocks(store, now, '\n');
  return hashBlocks(rendered.profiles, rendered.records) !== stored.combined;
}

export function mirrorStatus(store: Store, filePath: string): RosterMirrorStatus {
  const conflict = store.getMeta(metaKey(filePath, 'conflict'));
  if (conflict) {
    let parsed: { detectedAt?: number; message?: string } = {};
    try { parsed = JSON.parse(conflict) as typeof parsed; } catch { /* ignore */ }
    return { path: filePath, state: 'conflict', conflictDetectedAt: parsed.detectedAt ?? null, message: parsed.message ?? null };
  }
  return { path: filePath, state: isMirrorDirty(store, filePath) ? 'dirty' : 'synced', conflictDetectedAt: null, message: null };
}

export function recordMirrorConflict(store: Store, filePath: string, now: number, message: string): RosterMirrorStatus {
  store.setMeta(metaKey(filePath, 'conflict'), JSON.stringify({ detectedAt: now, message }));
  return { path: filePath, state: 'conflict', conflictDetectedAt: now, message };
}

export interface ManagedBlockInspection {
  edits: { id: FieldRecordId; summary: string }[];
  /** True if the profiles managed block on disk differs from what SQLite renders (hand-edited or deleted). */
  profilesEdited: boolean;
  /** Unrecognized lines inside the records managed block. */
  unknownRecordLines: string[];
  /** True if either managed block is missing from disk while the file exists. */
  missingBlocks: boolean;
  /** Exact normalized records block from the last kernel render, for full-diff verification on import. */
  recordsBaseline: string | null;
  /** Exact normalized records block currently on disk. */
  recordsDiskInner: string | null;
}

/**
 * Inspects both managed blocks on disk before an `import` resolution so unimported edits (e.g. hand-edited
 * profile summaries, heading/date/model edits, deleted lines or unrecognized record lines) are never silently overwritten.
 */
export function inspectManagedConflict(store: Store, filePath: string, now: number): ManagedBlockInspection {
  if (!fs.existsSync(filePath)) return { edits: [], profilesEdited: false, unknownRecordLines: [], missingBlocks: false, recordsBaseline: null, recordsDiskInner: null };
  const raw = fs.readFileSync(filePath, 'utf8');
  const foundP = findBlock(raw, 'profiles');
  const foundR = findBlock(raw, 'records');
  if (!foundP || !foundR) return { edits: [], profilesEdited: !foundP, unknownRecordLines: [], missingBlocks: true, recordsBaseline: null, recordsDiskInner: null };
  const rendered = renderManagedBlocks(store, now, '\n');
  const diskProfilesSha = sha256(normalize(foundP.inner));
  const stored = readStoredHashes(store, filePath);
  const expectedProfilesSha = stored?.profilesSha ?? sha256(normalize(rendered.profiles));
  const profilesEdited = diskProfilesSha !== expectedProfilesSha && diskProfilesSha !== sha256(normalize(rendered.profiles));
  const edits: { id: FieldRecordId; summary: string }[] = [];
  const unknownRecordLines: string[] = [];
  for (const line of normalize(foundR.inner).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('##') || trimmed === '（暂无）') continue;
    const m = /^-\s.*\|\s*([^|]*?)\s*<!--\s*fr:(\S+)\s*-->\s*$/.exec(trimmed);
    if (m) {
      const summary = m[1]!.replace(/［中途换模型］$/, '').trim();
      edits.push({ id: m[2] as FieldRecordId, summary });
    } else {
      unknownRecordLines.push(trimmed);
    }
  }
  return {
    edits, profilesEdited, unknownRecordLines, missingBlocks: false,
    recordsBaseline: stored?.recordsText ?? normalize(rendered.records),
    recordsDiskInner: normalize(foundR.inner),
  };
}

export type RecordsBaselineDiff =
  | { ok: true; changed: Array<{ id: FieldRecordId; baseSummary: string; diskSummary: string }> }
  | { ok: false; reason: string };

const RECORD_LINE_RE = /^(-[^|]*\|[^|]*\|[^|]*\|\s*)([^|]*?)(\s*<!--\s*fr:(\S+)\s*-->\s*)$/;
const splitFlag = (mid: string) => {
  const trimmed = mid.trimEnd();
  return trimmed.endsWith('［中途换模型］')
    ? { summary: trimmed.slice(0, -'［中途换模型］'.length).trim(), flag: '［中途换模型］' }
    : { summary: trimmed.trim(), flag: '' };
};

/**
 * Strictly diffs the disk records block against the last rendered baseline:
 * verifies line count, headings/blank lines, per-line `fr:ID` identity, date/task/model prefix and flags,
 * returning ONLY lines whose summary actually changed on disk relative to the baseline.
 */
export function diffRecordsFromBaseline(baseline: string | null, diskInner: string | null): RecordsBaselineDiff {
  const fail = (reason: string): RecordsBaselineDiff => ({ ok: false, reason });
  if (baseline === null || diskInner === null) return fail('缺少上次渲染基线，无法安全导入 records 受控区块');
  const baseLines = normalize(baseline).split('\n'), diskLines = normalize(diskInner).split('\n');
  if (baseLines.length !== diskLines.length) return fail('records 受控区块包含增删行，无法自动导入；已保留原文件与冲突状态');
  const changed: Array<{ id: FieldRecordId; baseSummary: string; diskSummary: string }> = [];
  for (let i = 0; i < baseLines.length; i++) {
    const bLine = baseLines[i]!, dLine = diskLines[i]!;
    const bm = RECORD_LINE_RE.exec(bLine), dm = RECORD_LINE_RE.exec(dLine);
    if (!bm && !dm) {
      if (bLine !== dLine) return fail('records 受控区块包含非摘要改动（如修改了标题或注释）；已保留原文件与冲突状态');
      continue;
    }
    if (!bm || !dm) return fail('records 受控区块的记录行结构被修改；已保留原文件与冲突状态');
    if (bm[4] !== dm[4]) return fail(`records 受控区块第 ${i + 1} 行的记录标识（fr:${bm[4]}）与磁盘（fr:${dm[4]}）不一致；已拒绝导入并保留原文件`);
    if (bm[1] !== dm[1] || bm[3] !== dm[3]) return fail(`records 受控区块记录 fr:${bm[4]} 的日期/任务/模型列或标记被修改；已保留原文件与冲突状态`);
    const bParts = splitFlag(bm[2]!), dParts = splitFlag(dm[2]!);
    if (bParts.flag !== dParts.flag) return fail(`records 受控区块记录 fr:${bm[4]} 的归属标记被修改；已保留原文件与冲突状态`);
    if (dParts.summary !== bParts.summary) changed.push({ id: bm[4] as FieldRecordId, baseSummary: bParts.summary, diskSummary: dParts.summary });
  }
  return { ok: true, changed };
}

/** True when every disk record line maps to a rendered record with the same summary and no foreign lines exist. */
function recordsAddNothing(diskInner: string, renderedRecords: string): boolean {
  const known = new Map<string, string>();
  for (const line of normalize(renderedRecords).split('\n')) {
    const m = RECORD_LINE_RE.exec(line.trim());
    if (m) known.set(m[4]!, splitFlag(m[2]!).summary);
  }
  for (const line of normalize(diskInner).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('##') || trimmed === '（暂无）') continue;
    const m = RECORD_LINE_RE.exec(trimmed);
    if (!m || known.get(m[4]!) !== splitFlag(m[2]!).summary) return false;
  }
  return true;
}

export const normalizeRecordSummaryForMirror = clean;
