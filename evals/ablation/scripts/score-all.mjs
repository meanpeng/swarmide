#!/usr/bin/env node
// Scoring pipeline over finished runs.
//   score-all.mjs auto    -> runs/<id>/auto.json (hidden probes + regression)          [no condition info used]
//   score-all.mjs blind   -> blind/<sample>.md, blind/_map.json (sample -> run id, kept private until judging is done)
//   score-all.mjs judge   -> judge/<sample>-<k>.{json,raw.txt,last.txt}, 2 calls per sample
//   score-all.mjs reveal  -> scorecard.json / scorecard.md (first step that reads plan.json's id -> condition map)
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ABL, HERE, readJson } from './lib.mjs';

const stage = process.argv[2];
const runsDir = path.join(ABL, 'runs');
const finished = () => fs.readdirSync(runsDir).filter((id) => fs.existsSync(path.join(runsDir, id, 'meta.json'))).sort();
const BLIND = path.join(ABL, 'blind');
const JUDGE = path.join(ABL, 'judge');
const planOf = () => readJson(path.join(ABL, 'plan.json')).runs;

if (stage === 'auto') {
  for (const id of finished()) {
    const out = path.join(runsDir, id, 'auto.json');
    if (fs.existsSync(out)) continue;
    const task = planOf().find((r) => r.id === id).task; // task id only; condition not read here
    const r = spawnSync(process.execPath, [path.join(HERE, 'score-auto.mjs'), task, path.join(runsDir, id, 'repo'), out], { encoding: 'utf8', timeout: 1800000 });
    console.log(id, (r.stdout || r.stderr).slice(0, 200));
  }
} else if (stage === 'blind') {
  // Re-blinding would re-randomise sample ids and silently mismatch existing judge outputs: refuse if a map already exists.
  if (fs.existsSync(path.join(BLIND, '_map.json')) || (fs.existsSync(JUDGE) && fs.readdirSync(JUDGE).length)) { console.error('REFUSED: blind/_map.json or judge outputs already exist; use a fresh ABL_DIR to re-score'); process.exit(2); }
  fs.mkdirSync(BLIND, { recursive: true });
  const ids = finished();
  const order = ids.map((id) => ({ id, k: crypto.randomBytes(4).toString('hex') })).sort((a, b) => a.k.localeCompare(b.k)).map((x) => x.id);
  const map = {};
  order.forEach((id, i) => {
    const s = `s${String(i + 1).padStart(2, '0')}`;
    const task = planOf().find((r) => r.id === id).task;
    const r = spawnSync(process.execPath, [path.join(HERE, 'blind.mjs'), task, path.join(runsDir, id, 'repo'), path.join(BLIND, `${s}.md`)], { encoding: 'utf8' });
    if (r.status !== 0) console.error(id, r.stderr);
    map[s] = id;
  });
  fs.writeFileSync(path.join(BLIND, '_map.json'), JSON.stringify(map, null, 2));
  console.log(`blinded ${order.length} samples`);
} else if (stage === 'judge') {
  fs.mkdirSync(JUDGE, { recursive: true });
  const samples = fs.readdirSync(BLIND).filter((f) => /^s\d+\.md$/.test(f)).sort();
  const jobs = [];
  for (const f of samples) for (const k of [1, 2]) if (!fs.existsSync(path.join(JUDGE, `${f.slice(0, -3)}-${k}.json`))) jobs.push([f, k]);
  const run = ([f, k]) => new Promise((resolve) => {
    import('node:child_process').then(({ spawn }) => {
      const p = spawn(process.execPath, [path.join(HERE, 'judge.mjs'), path.join(BLIND, f), JUDGE, `${f.slice(0, -3)}-${k}`], { stdio: 'inherit' });
      p.on('close', resolve);
    });
  });
  const q = [...jobs];
  await Promise.all(Array.from({ length: 3 }, async () => { for (let j; (j = q.shift());) await run(j); }));
} else if (stage === 'reveal') {
  const map = readJson(path.join(BLIND, '_map.json'));
  const plan = planOf();
  const rows = [];
  // Strict mode: refuse to produce a scorecard unless every run has an auto score and exactly 2 valid judge calls.
  const missing = [];
  for (const [s0, id0] of Object.entries(map)) {
    if (!fs.existsSync(path.join(runsDir, id0, 'auto.json'))) missing.push(`${id0}: auto.json`);
    // each raw judge output must embed the current sample text (guards against stale outputs attached to re-numbered samples)
    const body = fs.readFileSync(path.join(BLIND, `${s0}.md`), 'utf8').trim();
    for (const k of [1, 2]) { const rp = path.join(JUDGE, `${s0}-${k}.raw.txt`); if (!fs.existsSync(rp) || !fs.readFileSync(rp, 'utf8').includes(body)) missing.push(`${s0}-${k}: raw output does not match current sample`); }
    for (const k of [1, 2]) { let ok = false; try { const j = readJson(path.join(JUDGE, `${s0}-${k}.json`)).parsed; ok = j && [0, 1, 2].includes(j.correctness) && [0, 1, 2].includes(j.scope); } catch { /* missing */ } if (!ok) missing.push(`${s0}-${k}: judge`); }
  }
  if (Object.keys(map).length !== 18 || missing.length) { console.error('REVEAL REFUSED', Object.keys(map).length, missing); process.exit(2); }
  for (const [s, id] of Object.entries(map)) {
    const p = plan.find((r) => r.id === id);
    const auto = readJson(path.join(runsDir, id, 'auto.json'));
    const js = [1, 2].map((k) => { try { return readJson(path.join(JUDGE, `${s}-${k}.json`)).parsed; } catch { return null; } }).filter(Boolean);
    const jc = js.length ? js.reduce((a, j) => a + j.correctness, 0) / js.length : null;
    const jsx = js.length ? js.reduce((a, j) => a + j.scope, 0) / js.length : null;
    const autoScore = auto.build ? auto.probePass + (auto.regression?.ok ? 1 : 0) : 0;
    const total = jc === null ? null : autoScore + jc + jsx;
    rows.push({ sample: s, id, task: p.task, cond: p.cond, rep: p.rep, build: auto.build, probes: auto.probes, probePass: auto.probePass, regressionOk: auto.regression?.ok ?? false, newFailures: auto.regression?.newFailures ?? [], autoScore, judgeCorrectness: jc, judgeScope: jsx, judgeCalls: js.length, total });
  }
  rows.sort((a, b) => a.task.localeCompare(b.task) || a.cond.localeCompare(b.cond) || a.rep - b.rep);
  const med = (xs) => { const s = xs.slice().sort((a, b) => a - b); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };
  const summary = {};
  for (const c of ['A', 'B', 'C']) {
    const all = rows.filter((r) => r.cond === c && r.total !== null).map((r) => r.total);
    summary[c] = { n: all.length, median: med(all), min: Math.min(...all), max: Math.max(...all), T1: med(rows.filter((r) => r.cond === c && r.task === 'T1').map((r) => r.total)), T2: med(rows.filter((r) => r.cond === c && r.task === 'T2').map((r) => r.total)) };
  }
  fs.writeFileSync(path.join(ABL, 'scorecard.json'), JSON.stringify({ rows, summary }, null, 2));
  const md = ['| 任务 | 条件 | 次 | run | 构建 | 探针 | 回归 | 自动/6 | 评判正确 | 评判范围 | 总分/10 |', '|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.task} | ${r.cond} | ${r.rep} | ${r.id} | ${r.build ? '✓' : '✗'} | ${r.probePass}/5 | ${r.regressionOk ? '✓' : '✗'} | ${r.autoScore} | ${r.judgeCorrectness} | ${r.judgeScope} | ${r.total} |`),
    '', '| 条件 | n | 中位数 | 最小 | 最大 | T1 中位 | T2 中位 |', '|---|---|---|---|---|---|---|',
    ...Object.entries(summary).map(([c, s]) => `| ${c} | ${s.n} | ${s.median} | ${s.min} | ${s.max} | ${s.T1} | ${s.T2} |`)].join('\n');
  fs.writeFileSync(path.join(ABL, 'scorecard.md'), md + '\n');
  console.log(md);
}
