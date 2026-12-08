#!/usr/bin/env node
// Build the six source repos (task x condition). Each is a single-root-commit repo (no history => no answer leakage).
// Trees differ only in the text under test: README.md and docs/*.md (CLAUDE.md is byte-identical in all conditions).
import fs from 'node:fs';
import path from 'node:path';
import { ABL, BASELINE, CONDS, EVAL_DIR, REPO, TASKS, sh } from './lib.mjs';

const CLAUDE_MD = `# SwarmIDE

npm-workspaces monorepo (packages/shared, packages/kernel, apps/desktop), Node >= 24, TypeScript. Dependencies are already installed.

- Kernel tests, one file: \`cd packages/kernel && node scripts/build.mjs && node --test dist/packages/kernel/test/<name>.test.js\`
- Kernel tests, all: \`npm test --workspace=@swarmide/kernel\`
- Typecheck: \`npm run typecheck --workspace=@swarmide/kernel\`
`;
const B_SECTIONS = [1, 2, 5, 7, 8, 9, 10, 11, 15]; // from docs/agent-text-audit.md class-C sections + task relevance

function archive(dest) {
  fs.mkdirSync(dest, { recursive: true });
  sh('sh', ['-c', `git -C '${REPO}' archive ${BASELINE} | tar -x -C '${dest}'`]);
}

function filterArchitecture(text) {
  const parts = text.split(/^(?=## \d+\. )/m);
  const head = parts.shift();
  const keep = parts.filter((p) => B_SECTIONS.includes(Number(p.match(/^## (\d+)\./)[1])));
  return head + keep.join('');
}

function commit(dir) {
  const env = { ...process.env, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };
  sh('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  sh('git', ['add', '-A'], { cwd: dir });
  sh('git', ['commit', '-q', '-m', 'init'], { cwd: dir, env });
  return sh('git', ['rev-parse', 'HEAD'], { cwd: dir }).trim();
}

fs.rmSync(path.join(ABL, 'srcrepos'), { recursive: true, force: true });
const manifest = {};
for (const t of TASKS) for (const c of CONDS) {
  const dir = path.join(ABL, 'srcrepos', `${t}-${c}`);
  archive(dir);
  sh('patch', ['-p0', '-s', '-i', path.join(EVAL_DIR, 'strip', `${t}.patch`)], { cwd: dir });
  // drop everything that is not product code or the text under test (e.g. a stray evals/ dir)
  fs.rmSync(path.join(dir, 'evals'), { recursive: true, force: true });
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), CLAUDE_MD);
  if (c === 'C') { fs.rmSync(path.join(dir, 'README.md')); fs.rmSync(path.join(dir, 'docs'), { recursive: true }); }
  if (c === 'B') {
    fs.rmSync(path.join(dir, 'README.md')); fs.rmSync(path.join(dir, 'docs/SPIKE_REPORT.md'));
    const p = path.join(dir, 'docs/ARCHITECTURE.md');
    fs.writeFileSync(p, filterArchitecture(fs.readFileSync(p, 'utf8')));
  }
  const sha = commit(dir);
  const tree = sh('git', ['rev-parse', 'HEAD^{tree}'], { cwd: dir }).trim();
  manifest[`${t}-${c}`] = { sha, tree };
}
fs.writeFileSync(path.join(ABL, 'manifest-srcrepos.json'), JSON.stringify(manifest, null, 2));
console.log(JSON.stringify(manifest, null, 2));
