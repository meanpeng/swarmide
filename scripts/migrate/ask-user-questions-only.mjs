#!/usr/bin/env node
// Contract 0.8.0: ask_user gate state keeps only `questions` / `answers`.
// Rewrites `gates.state_json` of ask_user rows in a copy of a schema v7 database:
//   - top-level question/options/multiSelect → questions[] (only when questions is missing)
//   - answer/selectedOption(s) on an answered gate → answers[] (only when answers is missing)
//   - closing text of a cancelled/superseded gate → resolution
//   - seatHandle → askerHandle, answerSeq → receiptSeq
// The board_events audit log is immutable and is not touched; readers ignore the extra keys there.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const SCHEMA_VERSION = '7';
const LEGACY_KEYS = [
  'question',
  'options',
  'multiSelect',
  'answer',
  'selectedOption',
  'selectedOptions',
  'seatHandle',
  'answerSeq',
  'superseded',
];
const sidecars = ['-wal', '-shm', '-journal'];

const str = (v) => typeof v === 'string' && v.trim().length > 0;
const cleanOptions = (raw) =>
  Array.isArray(raw)
    ? [
        ...new Set(
          raw
            .filter((o) => typeof o === 'string')
            .map((o) => o.trim())
            .filter(Boolean),
        ),
      ]
    : [];

/** Converts one ask_user gate state. Returns `null` when nothing changes, `{ error }` when no question can be recovered. */
export function convertAskUserState(state) {
  if (!LEGACY_KEYS.some((key) => key in state)) return null;
  const next = { ...state };
  if (!Array.isArray(next.questions) || next.questions.length === 0) {
    if (!str(state.question)) return { error: 'no question text to recover' };
    next.questions = [
      {
        question: state.question.trim(),
        options: cleanOptions(state.options),
        ...(state.multiSelect === true ? { multiSelect: true } : {}),
      },
    ];
  }
  if (!str(next.askerHandle) && str(state.seatHandle)) next.askerHandle = state.seatHandle;
  if (typeof next.receiptSeq !== 'number' && typeof state.answerSeq === 'number') next.receiptSeq = state.answerSeq;

  const closedWithoutAnswer = state.resolvedBy === 'cancelled' || state.superseded === true;
  if (closedWithoutAnswer) {
    if (!str(next.resolution) && str(state.answer)) next.resolution = state.answer.trim();
  } else if (state.status === 'resolved' && !Array.isArray(next.answers)) {
    const selectedOptions = Array.isArray(state.selectedOptions)
      ? state.selectedOptions.filter(str)
      : str(state.selectedOption)
        ? [state.selectedOption]
        : [];
    const answer = str(state.answer) ? state.answer.trim() : '';
    const customText = answer && answer !== selectedOptions.join('、') ? answer : undefined;
    if (selectedOptions.length || customText) next.answers = [{ questionIndex: 0, selectedOptions, ...(customText ? { customText } : {}) }];
  }
  for (const key of LEGACY_KEYS) delete next[key];
  return { state: next };
}

function checkOffline(file) {
  for (const suffix of sidecars) {
    if (fs.existsSync(file + suffix)) throw new Error(`Close SwarmIDE and use a checkpointed SQLite file; found ${suffix} beside ${file}`);
  }
}

export function migrateAskUserPayloads({ from, to, dryRun = false }) {
  const source = path.resolve(from);
  const target = path.resolve(to);
  if (!fs.statSync(source).isFile()) throw new Error('Source must be a regular SQLite file');
  if (fs.existsSync(target)) throw new Error(`Target already exists: ${target}`);
  checkOffline(source);
  if (!dryRun) fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  const db = new DatabaseSync(dryRun ? source : target, { readOnly: dryRun });
  let done = false;
  try {
    const version = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value;
    if (version !== SCHEMA_VERSION) throw new Error(`Expected schema_version '${SCHEMA_VERSION}', found '${String(version)}'`);
    const rows = db.prepare("SELECT task_id, seq, state_json FROM gates WHERE kind = 'ask_user' ORDER BY task_id, seq").all();
    const report = { scanned: rows.length, converted: 0, unchanged: 0, failed: [] };
    const update = dryRun ? null : db.prepare('UPDATE gates SET state_json = ?, version = version + 1 WHERE task_id = ? AND seq = ?');
    if (!dryRun) db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) {
        let state;
        try {
          state = JSON.parse(String(row.state_json));
        } catch {
          report.failed.push({ taskId: row.task_id, seq: row.seq, reason: 'invalid JSON' });
          continue;
        }
        const result = convertAskUserState(state);
        if (result === null) {
          report.unchanged++;
          continue;
        }
        if (result.error) {
          report.failed.push({ taskId: row.task_id, seq: row.seq, reason: result.error });
          continue;
        }
        update?.run(JSON.stringify(result.state), row.task_id, row.seq);
        report.converted++;
      }
      if (!dryRun) db.exec('COMMIT');
    } catch (err) {
      if (!dryRun) db.exec('ROLLBACK');
      throw err;
    }
    done = true;
    return { dryRun, target: dryRun ? null : target, ...report };
  } finally {
    db.close();
    if (!dryRun && !done) fs.rmSync(target, { force: true });
  }
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--from' || arg === '--to') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing path for ${arg}`);
      options[arg.slice(2)] = value;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!options.from || !options.to)
    throw new Error('Usage: node scripts/migrate/ask-user-questions-only.mjs --from <kernel.sqlite> --to <migrated.sqlite> [--dry-run]');
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(migrateAskUserPayloads(parseArgs(process.argv.slice(2))), null, 2));
  } catch (err) {
    console.error(`[migrate ask_user] ${err.message}`);
    process.exitCode = 1;
  }
}
