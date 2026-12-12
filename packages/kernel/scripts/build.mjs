#!/usr/bin/env node
// Dependency-free build for @swarmide/kernel.
// 1. tsc emits packages/kernel + the parts of packages/shared it imports into dist/ (rootDir = repo root).
// 2. Post-process: the sources use TypeScript `moduleResolution: Bundler` (extensionless relative imports and the
//    `@swarmide/shared` workspace package). Plain Node ESM needs explicit file paths, so every emitted specifier is
//    rewritten to a concrete relative `.js` path. The result runs under `node` and Electron `utilityProcess` as-is.
// 3. Non-TS runtime assets (*.sql) are copied next to their modules.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(PKG, '../..');
const readOnlyTest = process.argv[2] === '--test-readonly';
const DIST = readOnlyTest ? fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-kernel-test-')) : path.join(PKG, 'dist');
const require = createRequire(import.meta.url);

if (readOnlyTest) {
  const nmLink = path.join(DIST, 'node_modules');
  process.on('exit', () => {
    try {
      fs.unlinkSync(nmLink);
    } catch {
      /* ignore */
    }
    fs.rmSync(DIST, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(DIST, 'package.json'), JSON.stringify({ type: 'module' }));
  fs.symlinkSync(path.join(REPO, 'node_modules'), nmLink, 'dir');
} else {
  fs.rmSync(DIST, { recursive: true, force: true });
}

const tsPkg = require.resolve('typescript/package.json');
const tscBin = path.join(path.dirname(tsPkg), JSON.parse(fs.readFileSync(tsPkg, 'utf8')).bin.tsc);
const r = spawnSync(process.execPath, [tscBin, '-p', path.join(PKG, 'tsconfig.build.json'), '--outDir', DIST], {
  stdio: 'inherit',
  cwd: PKG,
});
if (r.status !== 0) process.exit(r.status ?? 1);

const sharedRoot = path.join(DIST, 'packages/shared/src');
const PACKAGE_MAP = {
  '@swarmide/shared': path.join(sharedRoot, 'index.js'),
  '@swarmide/shared/codex': path.join(sharedRoot, 'codex-protocol.js'),
};

function resolveSpecifier(fromFile, spec) {
  if (PACKAGE_MAP[spec]) return toRelative(fromFile, PACKAGE_MAP[spec]);
  if (!spec.startsWith('./') && !spec.startsWith('../')) return spec;
  if (/\.(m?js|json|node)$/.test(spec)) return spec;
  const base = path.resolve(path.dirname(fromFile), spec);
  if (fs.existsSync(base + '.js')) return spec + '.js';
  if (fs.existsSync(path.join(base, 'index.js'))) return spec.replace(/\/$/, '') + '/index.js';
  return spec;
}
function toRelative(fromFile, target) {
  let rel = path.relative(path.dirname(fromFile), target).split(path.sep).join('/');
  if (!rel.startsWith('.')) rel = './' + rel;
  return rel;
}

const SPEC_RE = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])([^"'\n]+)\2/g;
let rewritten = 0;
function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p);
    else if (ent.name.endsWith('.js')) {
      const src = fs.readFileSync(p, 'utf8');
      const out = src.replace(SPEC_RE, (_m, lead, q, spec) => `${lead}${q}${resolveSpecifier(p, spec)}${q}`);
      if (out !== src) {
        fs.writeFileSync(p, out);
        rewritten++;
      }
    }
  }
}
walk(DIST);

// copy runtime assets
function copyAssets(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return;
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isDirectory()) copyAssets(s, d);
    else if (ent.name.endsWith('.sql')) {
      fs.mkdirSync(dstDir, { recursive: true });
      fs.copyFileSync(s, d);
    }
  }
}
copyAssets(path.join(PKG, 'src'), path.join(DIST, 'packages/kernel/src'));

// Flat top-level entrypoints expected by Electron main (`dist/entry-electron.js`) and headless CLI (`dist/entry-stdio.js`, `dist/entry-run.js`).
fs.writeFileSync(path.join(DIST, 'entry-electron.js'), "import './packages/kernel/src/entry-electron.js';\n", 'utf8');
fs.writeFileSync(path.join(DIST, 'entry-stdio.js'), "#!/usr/bin/env node\nimport './packages/kernel/src/entry-stdio.js';\n", 'utf8');
fs.writeFileSync(path.join(DIST, 'entry-run.js'), "#!/usr/bin/env node\nimport './packages/kernel/src/entry-run.js';\n", 'utf8');

// entry points must be executable for `bin` usage
for (const p of [
  path.join(DIST, 'entry-stdio.js'),
  path.join(DIST, 'packages/kernel/src/entry-stdio.js'),
  path.join(DIST, 'entry-run.js'),
  path.join(DIST, 'packages/kernel/src/entry-run.js'),
  path.join(DIST, 'packages/kernel/src/mcp/shim.js'),
]) {
  if (fs.existsSync(p)) fs.chmodSync(p, 0o755);
}
console.log(`[kernel build] ok: ${path.relative(REPO, DIST)} (${rewritten} modules rewritten)`);

if (readOnlyTest) {
  const { runKernelTests } = await import('./test.mjs');
  process.exitCode = runKernelTests({
    distDir: DIST,
    args: process.argv.slice(3),
    env: { ...process.env, SWARMIDE_TEST_PACKAGE_DIR: PKG },
  });
}
