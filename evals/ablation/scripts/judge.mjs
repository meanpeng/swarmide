#!/usr/bin/env node
// Independent judge: codex (a different model family from the tested claude). Reads blinded sample, writes raw output + parsed scores.
// usage: judge.mjs <sample.md> <out-dir> <label>
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EVAL_DIR } from './lib.mjs';

const [sample, outDir, label] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const prompt = `${fs.readFileSync(path.join(EVAL_DIR, 'JUDGE_RUBRIC.md'), 'utf8')}\n\n----\n\n${fs.readFileSync(sample, 'utf8')}`;
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-')); // empty dir: the judge sees no repo
const lastMsg = path.join(outDir, `${label}.last.txt`);
const r = spawnSync('codex', ['exec', '--skip-git-repo-check', '-s', 'read-only', '-C', cwd, '--ephemeral', '-o', lastMsg, '-'], { input: prompt, encoding: 'utf8', timeout: 600000 });
fs.writeFileSync(path.join(outDir, `${label}.raw.txt`), `exit=${r.status}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`);
let parsed = null;
try { const t = fs.readFileSync(lastMsg, 'utf8'); parsed = JSON.parse(t.match(/\{[\s\S]*\}/)[0]); } catch { /* leave null */ }
fs.writeFileSync(path.join(outDir, `${label}.json`), JSON.stringify({ label, parsed }, null, 2));
console.log(label, JSON.stringify(parsed));
