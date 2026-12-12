#!/usr/bin/env node
/**
 * File-size ratchet for production TypeScript sources (`packages/<pkg>/src`, `apps/<app>/src`).
 *
 * Rules:
 * - Any new or non-baselined production `.ts`/`.tsx` file exceeding MAX_LINES (600) fails immediately.
 * - Existing oversized files registered in `scripts/size-baseline.json` may only shrink or stay <= their recorded cap.
 * - Stale baseline entries (deleted files or files now <= MAX_LINES) are reported so the baseline can be tightened.
 *
 * Usage:
 *   node scripts/check-size.mjs          # verify against baseline
 *   node scripts/check-size.mjs --tighten # update baseline entries downward when files shrink
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_LINES = 600;
const ROOTS = ['packages/shared/src', 'packages/kernel/src', 'apps/desktop/src'];
const EXCLUDE = ['**/*.test.*', '**/*.spec.*', '**/test/**', '**/*.d.ts', '**/generated/**'];

const repo = fileURLToPath(new URL('..', import.meta.url));
const baselinePath = path.join(repo, 'scripts', 'size-baseline.json');
const tighten = process.argv.includes('--tighten');

function countLines(absPath) {
  const text = fs.readFileSync(absPath, 'utf8');
  if (text.length === 0) return 0;
  return text.split(/\r?\n/).length;
}

const baselineRaw = fs.existsSync(baselinePath) ? JSON.parse(fs.readFileSync(baselinePath, 'utf8')) : { maxLines: MAX_LINES, files: {} };
const baselineFiles = baselineRaw.files ?? {};

const currentOversized = new Map();
const violations = [];
const shrinkable = [];

for (const root of ROOTS) {
  const absRoot = path.join(repo, root);
  if (!fs.existsSync(absRoot)) continue;
  for (const rel of fs.globSync('**/*.{ts,tsx}', { cwd: absRoot, exclude: EXCLUDE })) {
    const posixRel = path.posix.join(root, rel.split(path.sep).join('/'));
    const lines = countLines(path.join(absRoot, rel));
    if (lines > MAX_LINES) {
      currentOversized.set(posixRel, lines);
      const cap = baselineFiles[posixRel];
      if (cap === undefined) {
        violations.push(
          `[NEW >${MAX_LINES}] ${posixRel}: ${lines} lines (limit ${MAX_LINES}). Split cohesive responsibilities into smaller modules instead of growing a monolith.`,
        );
      } else if (lines > cap) {
        violations.push(
          `[GREW] ${posixRel}: ${lines} lines exceeds baseline cap ${cap} (+${lines - cap}). Extract a helper/submodule so this file never grows past ${cap} lines.`,
        );
      } else if (lines < cap) {
        shrinkable.push({ file: posixRel, prev: cap, next: lines });
      }
    } else if (posixRel in baselineFiles) {
      shrinkable.push({ file: posixRel, prev: baselineFiles[posixRel], next: lines });
    }
  }
}

for (const [file, cap] of Object.entries(baselineFiles)) {
  if (!fs.existsSync(path.join(repo, file))) {
    shrinkable.push({ file, prev: cap, next: 0 });
  }
}

if (tighten && violations.length === 0) {
  const nextFiles = Object.fromEntries([...currentOversized.entries()].sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(baselinePath, `${JSON.stringify({ maxLines: MAX_LINES, files: nextFiles }, null, 2)}\n`, 'utf8');
  console.log(`[check-size] baseline tightened (${Object.keys(nextFiles).length} oversized files).`);
  process.exit(0);
}

if (violations.length > 0) {
  console.error(`[check-size] FAILED (${violations.length} size-ratchet violation${violations.length > 1 ? 's' : ''}):`);
  for (const v of violations) console.error(`  - ${v}`);
  console.error(
    '[check-size] See AGENTS.md for module decomposition guidelines. Do NOT raise existing caps in scripts/size-baseline.json.',
  );
  process.exit(1);
}

const note =
  shrinkable.length > 0
    ? ` (${shrinkable.length} baseline file(s) shrank — run \`node scripts/check-size.mjs --tighten\` to ratchet down)`
    : '';
console.log(`[check-size] ok: 0 violations (${currentOversized.size} baselined files <= cap, max ${MAX_LINES} lines for new files)${note}`);
