#!/usr/bin/env node
/**
 * `npm install` (prepare) hook: point git at the versioned hooks in `.githooks/`.
 * No-op in CI, outside a git checkout, or when git is unavailable.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));

if (process.env.CI) process.exit(0);
const inside = spawnSync('git', ['-C', repo, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
if (inside.status !== 0 || inside.stdout.trim() !== 'true') process.exit(0);

const current = spawnSync('git', ['-C', repo, 'config', '--get', 'core.hooksPath'], { encoding: 'utf8' });
if (current.stdout.trim() === '.githooks') process.exit(0);

const set = spawnSync('git', ['-C', repo, 'config', 'core.hooksPath', '.githooks'], { encoding: 'utf8' });
if (set.status === 0) console.log('[hooks] core.hooksPath -> .githooks (pre-push runs fast checks; skip with --no-verify)');
