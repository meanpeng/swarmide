#!/usr/bin/env node
/**
 * Lint ratchet over oxlint (rules in `.oxlintrc.json`).
 *
 * Rules:
 * - Any violation in a file/rule pair not registered in `scripts/lint-baseline.json` fails.
 * - Baselined pairs may only keep or lower their recorded count, never grow.
 * - Pairs that dropped below their cap (or disappeared) are reported so the baseline can be tightened.
 *
 * Usage:
 *   node scripts/check-lint.mjs           # verify against baseline
 *   node scripts/check-lint.mjs --tighten # lower baseline entries to current counts (never raises them)
 *   node scripts/check-lint.mjs --init    # one-time bootstrap: write the baseline when none exists yet
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TARGETS = ['packages', 'apps', 'scripts'];

const repo = fileURLToPath(new URL('..', import.meta.url));
const baselinePath = path.join(repo, 'scripts', 'lint-baseline.json');
const tighten = process.argv.includes('--tighten');
const init = process.argv.includes('--init');
if (init && fs.existsSync(baselinePath)) {
  console.error('[check-lint] --init refused: scripts/lint-baseline.json already exists (use --tighten to lower it).');
  process.exit(1);
}
const bin = path.join(repo, 'node_modules', '.bin', 'oxlint');

const run = spawnSync(bin, ['--format=json', ...TARGETS], {
  cwd: repo,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
let report;
try {
  report = JSON.parse(run.stdout);
} catch {
  console.error(`[check-lint] oxlint did not produce a JSON report (${run.error?.message ?? `exit ${run.status}`}):`);
  console.error(`${run.stdout ?? ''}${run.stderr ?? ''}`.trim());
  process.exit(1);
}

/** @type {Map<string, Map<string, number>>} file -> rule -> count */
const current = new Map();
const firstLine = new Map();
for (const d of report.diagnostics ?? []) {
  const file = d.filename.split(path.sep).join('/');
  const rule = d.code;
  const rules = current.get(file) ?? new Map();
  rules.set(rule, (rules.get(rule) ?? 0) + 1);
  current.set(file, rules);
  const key = `${file}\0${rule}`;
  if (!firstLine.has(key)) firstLine.set(key, d.labels?.[0]?.span?.line);
}

const baseline = fs.existsSync(baselinePath) ? (JSON.parse(fs.readFileSync(baselinePath, 'utf8')).files ?? {}) : {};

const violations = [];
const shrinkable = [];
for (const [file, rules] of current) {
  for (const [rule, count] of rules) {
    const cap = baseline[file]?.[rule];
    const at = firstLine.get(`${file}\0${rule}`);
    if (cap === undefined) {
      violations.push(`[NEW] ${file}${at ? `:${at}` : ''} ${rule}: ${count} violation(s), none allowed.`);
    } else if (count > cap) {
      violations.push(`[GREW] ${file} ${rule}: ${count} exceeds baseline cap ${cap} (+${count - cap}).`);
    } else if (count < cap) {
      shrinkable.push(`${file} ${rule}`);
    }
  }
}
for (const [file, rules] of Object.entries(baseline)) {
  for (const rule of Object.keys(rules)) {
    if (!current.get(file)?.has(rule)) shrinkable.push(`${file} ${rule}`);
  }
}

const total = (files) => Object.values(files).reduce((n, rules) => n + Object.values(rules).reduce((a, b) => a + b, 0), 0);

if (init || (tighten && violations.length === 0)) {
  const next = {};
  for (const file of [...current.keys()].sort()) {
    const rules = current.get(file);
    next[file] = Object.fromEntries([...rules.entries()].sort(([a], [b]) => a.localeCompare(b)));
  }
  fs.writeFileSync(baselinePath, `${JSON.stringify({ files: next }, null, 2)}\n`, 'utf8');
  console.log(
    `[check-lint] baseline ${init ? 'written' : 'tightened'} (${total(next)} grandfathered violations in ${Object.keys(next).length} files).`,
  );
  process.exit(0);
}

if (violations.length > 0) {
  console.error(`[check-lint] FAILED (${violations.length} lint-ratchet violation${violations.length > 1 ? 's' : ''}):`);
  for (const v of violations) console.error(`  - ${v}`);
  console.error('[check-lint] Run `npx oxlint <file>` for details. Fix the code; do NOT raise counts in scripts/lint-baseline.json.');
  process.exit(1);
}

const note =
  shrinkable.length > 0
    ? ` (${shrinkable.length} baseline entr${shrinkable.length > 1 ? 'ies' : 'y'} shrank — run \`node scripts/check-lint.mjs --tighten\` to ratchet down)`
    : '';
console.log(`[check-lint] ok: 0 new violations (${total(baseline)} grandfathered across ${Object.keys(baseline).length} files)${note}`);
