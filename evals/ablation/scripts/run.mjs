#!/usr/bin/env node
// Execute the pre-registered run matrix: fresh clone per run, isolated `claude -p`, transcript saved.
// usage: run.mjs plan | run.mjs go [--concurrency 3] | run.mjs smoke
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ABL, CONDS, EVAL_DIR, REPS, TASKS, linkNodeModules, sh } from './lib.mjs';

const MODEL = 'claude-sonnet-5-5';
const CLAUDE_ARGS = ['--model', MODEL, '--setting-sources', 'project', '--strict-mcp-config', '--disable-slash-commands',
  '--permission-mode', 'acceptEdits', '--allowedTools', 'Bash Edit Write Read Glob Grep',
  '--output-format', 'stream-json', '--verbose', '--max-turns', '80', '--max-budget-usd', '5', '--no-session-persistence'];
const PLAN = path.join(ABL, 'plan.json');

function makePlan() {
  if (fs.existsSync(PLAN)) return JSON.parse(fs.readFileSync(PLAN, 'utf8'));
  const runs = [];
  for (const task of TASKS) for (const cond of CONDS) for (const rep of REPS) runs.push({ task, cond, rep });
  // seeded shuffle of execution order so conditions are interleaved; opaque ids carry no information
  const rnd = crypto.randomBytes(4).readUInt32LE(0);
  let x = rnd || 1; const rand = () => (x = (x * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  for (let i = runs.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [runs[i], runs[j]] = [runs[j], runs[i]]; }
  runs.forEach((r, i) => { r.id = `r${String(i + 1).padStart(2, '0')}${crypto.randomBytes(2).toString('hex')}`; });
  fs.mkdirSync(ABL, { recursive: true });
  fs.writeFileSync(PLAN, JSON.stringify({ seed: rnd, model: MODEL, claudeArgs: CLAUDE_ARGS, runs }, null, 2));
  return JSON.parse(fs.readFileSync(PLAN, 'utf8'));
}

function runOne(r, prompt = null) {
  const dir = path.join(ABL, 'runs', r.id);
  const clone = path.join(dir, 'repo');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  sh('git', ['clone', '-q', path.join(ABL, 'srcrepos', `${r.task}-${r.cond}`), clone]);
  linkNodeModules(clone);
  const text = prompt ?? fs.readFileSync(path.join(EVAL_DIR, 'tasks', `${r.task}.md`), 'utf8');
  const out = fs.createWriteStream(path.join(dir, 'transcript.jsonl'));
  const err = fs.createWriteStream(path.join(dir, 'stderr.log'));
  const t0 = Date.now();
  return new Promise((resolve) => {
    const p = spawn('claude', ['-p', text, ...CLAUDE_ARGS], { cwd: clone, env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => p.kill('SIGKILL'), 30 * 60 * 1000);
    p.stdout.pipe(out); p.stderr.pipe(err);
    p.on('close', (code, sig) => {
      clearTimeout(timer);
      const meta = { id: r.id, code, sig, startedAt: new Date(t0).toISOString(), seconds: Math.round((Date.now() - t0) / 1000) };
      fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
      resolve(meta);
    });
  });
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'plan') { console.log(JSON.stringify(makePlan().runs.map((r) => r.id))); }
else if (cmd === 'smoke') { console.log(await runOne({ id: 'smoke', task: 'T1', cond: 'C' }, 'Reply with the single word OK.')); }
else if (cmd === 'go') {
  const conc = Number(rest[rest.indexOf('--concurrency') + 1]) || 3;
  const { runs } = makePlan();
  const queue = runs.filter((r) => !fs.existsSync(path.join(ABL, 'runs', r.id, 'meta.json')));
  const worker = async () => { for (let r; (r = queue.shift());) { console.log('start', r.id); const m = await runOne(r); console.log('done', JSON.stringify(m)); } };
  await Promise.all(Array.from({ length: conc }, worker));
}
