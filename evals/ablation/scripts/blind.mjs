#!/usr/bin/env node
// Produce a blinded, judge-ready sample from a finished run: only the task text and a sanitised diff.
// No branch name, SHA, condition, run id, absolute path or transcript text is included.
// usage: blind.mjs <task> <clone-dir> <out-file>
import fs from 'node:fs';
import path from 'node:path';
import { EVAL_DIR, sh } from './lib.mjs';

export function sanitisedDiff(dir) {
  sh('git', ['add', '-A', '-N'], { cwd: dir }); // ignored paths (node_modules, dist) are skipped by .gitignore
  let d = sh('git', ['diff', '--no-color', '--no-ext-diff', '--no-prefix', 'HEAD', '--', '.', ':!node_modules', ':!packages/kernel/dist', ':!CLAUDE.md'], { cwd: dir, maxBuffer: 64 * 1024 * 1024 });
  d = d.replace(/^index [0-9a-f]+\.\.[0-9a-f]+.*\n/gm, '');
  d = d.split(dir).join('<repo>');
  d = d.replace(/\b[0-9a-f]{40}\b/g, '<sha>').replace(/\/(?:private\/)?var\/folders\/[^\s'")]+/g, '<tmp>');
  return d;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const [task, dir, out] = process.argv.slice(2);
  const taskText = fs.readFileSync(path.join(EVAL_DIR, 'tasks', `${task}.md`), 'utf8');
  fs.writeFileSync(out, `## Task statement\n\n${taskText}\n## Submitted change (unified diff against the starting commit)\n\n\`\`\`diff\n${sanitisedDiff(dir) || '(empty diff)'}\n\`\`\`\n`);
}
