// Shared helpers for the ablation harness. All run artefacts live under ABL (outside the repo).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const EVAL_DIR = path.resolve(HERE, '..');
export const REPO = execFileSync('git', ['-C', HERE, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
export const BASELINE = '973a6bf';
// Override with ABL_DIR; default is a directory under the OS temp dir (never inside the repo).
export const ABL = process.env.ABL_DIR || path.join(process.env.TMPDIR || '/tmp', 'swarmide-ablation');
export const TASKS = ['T1', 'T2'];
export const CONDS = ['A', 'B', 'C'];
export const REPS = [1, 2, 3];

export const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });

/** node_modules for a clone: per-entry symlinks to the host's, except @swarmide (workspace links stay inside the clone). */
export function linkNodeModules(clone) {
  const src = path.join(REPO, 'node_modules');
  const dst = path.join(clone, 'node_modules');
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src)) {
    if (e === '@swarmide') continue;
    fs.symlinkSync(path.join(src, e), path.join(dst, e));
  }
  fs.mkdirSync(path.join(dst, '@swarmide'), { recursive: true });
  for (const [n, t] of [['desktop', '../../apps/desktop'], ['kernel', '../../packages/kernel'], ['shared', '../../packages/shared']]) {
    fs.symlinkSync(t, path.join(dst, '@swarmide', n));
  }
}

export function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }
