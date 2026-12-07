import assert from 'node:assert/strict';
import fs, { globSync, readFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { kernelPkgDir } from './helpers/replay';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// dist/packages/kernel/test -> actual compiled dist root (works for both packages/kernel/dist and test:readonly temp dir)
const DIST_ROOT = path.resolve(HERE, '../../..');

const NODE_BUILTINS = new Set<string>([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m.slice(5) : `node:${m}`)),
]);

interface AstNode {
  type?: string;
  source?: AstNode | null;
  callee?: AstNode | null;
  name?: string;
  arguments?: AstNode[];
  id?: AstNode | null;
  init?: AstNode | null;
  elements?: Array<AstNode | null>;
  value?: unknown;
  [key: string]: unknown;
}

interface OxcParser {
  parseSync(filename: string, sourceText: string): { program: AstNode; errors: unknown[] };
}

function loadOxcParser(repoDir: string): OxcParser {
  return createRequire(path.join(repoDir, 'package.json'))('oxc-parser') as OxcParser;
}

function collectSpecifiers(parser: OxcParser, filePath: string): string[] {
  const source = readFileSync(filePath, 'utf8');
  const { program, errors } = parser.parseSync(filePath, source);
  assert.equal(errors.length, 0, `parse errors in ${filePath}: ${JSON.stringify(errors)}`);
  const specs = new Set<string>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const n = node as AstNode;
    if (
      (n.type === 'ImportDeclaration'
        || n.type === 'ExportNamedDeclaration'
        || n.type === 'ExportAllDeclaration'
        || n.type === 'ImportExpression')
      && n.source?.type === 'Literal'
      && typeof n.source.value === 'string'
    ) {
      specs.add(n.source.value);
    } else if (
      n.type === 'CallExpression'
      && n.callee?.type === 'Identifier'
      && n.callee.name === 'require'
      && n.arguments?.[0]?.type === 'Literal'
      && typeof n.arguments[0].value === 'string'
    ) {
      specs.add(n.arguments[0].value);
    }
    for (const [k, v] of Object.entries(n)) {
      if (k === 'start' || k === 'end' || k === 'type' || k === 'value' || k === 'raw') continue;
      if (v && typeof v === 'object') walk(v);
    }
  };
  walk(program);
  return [...specs];
}

function extractBundledDepsWhitelist(parser: OxcParser, installScriptPath: string): string[] {
  const source = readFileSync(installScriptPath, 'utf8');
  const { program, errors } = parser.parseSync(installScriptPath, source);
  assert.equal(errors.length, 0, `parse errors in ${installScriptPath}: ${JSON.stringify(errors)}`);
  const found: string[] = [];
  let matched = false;
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object' || matched) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const n = node as AstNode;
    if (
      n.type === 'VariableDeclarator'
      && n.id?.type === 'Identifier'
      && n.id.name === 'KERNEL_BUNDLED_DEPS'
      && n.init?.type === 'ArrayExpression'
      && Array.isArray(n.init.elements)
    ) {
      matched = true;
      for (const el of n.init.elements) {
        if (el && el.type === 'Literal' && typeof el.value === 'string') found.push(el.value);
      }
      return;
    }
    for (const [k, v] of Object.entries(n)) {
      if (k === 'start' || k === 'end' || k === 'type' || k === 'value' || k === 'raw') continue;
      if (v && typeof v === 'object') walk(v);
    }
  };
  walk(program);
  assert.ok(matched && found.length > 0, 'scripts/install-mac.mjs must declare non-empty KERNEL_BUNDLED_DEPS');
  return found;
}

function barePackageName(spec: string): string {
  if (spec.startsWith('@')) {
    const parts = spec.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec;
  }
  return spec.split('/')[0]!;
}

test('compiled kernel dist bare imports are strictly covered by Node builtins, @swarmide/shared, and install-mac.mjs bundled deps', () => {
  const kernelDir = kernelPkgDir();
  const repoDir = path.resolve(kernelDir, '../..');
  const distDir = DIST_ROOT;
  const installScript = path.join(repoDir, 'scripts/install-mac.mjs');
  const parser = loadOxcParser(repoDir);

  assert.ok(fs.existsSync(path.join(distDir, 'entry-electron.js')), `kernel dist missing entry-electron.js at ${distDir}`);

  const bundledDeps = extractBundledDepsWhitelist(parser, installScript);
  const allowedBarePackages = new Set<string>(['@swarmide/shared', ...bundledDeps]);

  // 1. Every runtime dependency in packages/kernel/package.json (other than @swarmide/shared) must be bundled in install-mac.mjs
  const kernelPkg = JSON.parse(readFileSync(path.join(kernelDir, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
  for (const dep of Object.keys(kernelPkg.dependencies ?? {})) {
    if (dep === '@swarmide/shared') continue;
    assert.ok(
      bundledDeps.includes(dep),
      `packages/kernel/package.json dependency '${dep}' is NOT listed in scripts/install-mac.mjs KERNEL_BUNDLED_DEPS`,
    );
  }

  // 2. @swarmide/shared must NOT depend on zod (keeps renderer bundle untouched and shared runtime-agnostic)
  const sharedPkg = JSON.parse(readFileSync(path.join(repoDir, 'packages/shared/package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.equal(sharedPkg.dependencies?.zod, undefined, '@swarmide/shared must not depend on zod');
  assert.equal(sharedPkg.devDependencies?.zod, undefined, '@swarmide/shared must not dev-depend on zod');

  // 3. Bundled npm deps must not hide unbundled transitive runtime dependencies
  for (const dep of bundledDeps) {
    const depPkgPath = path.join(repoDir, 'node_modules', dep, 'package.json');
    assert.ok(fs.existsSync(depPkgPath), `bundled dep '${dep}' missing from node_modules`);
    const depPkg = JSON.parse(readFileSync(depPkgPath, 'utf8')) as { dependencies?: Record<string, string> };
    for (const sub of Object.keys(depPkg.dependencies ?? {})) {
      // node-pty uses node-addon-api only at build/gyp time or ships prebuilds
      if (dep === 'node-pty' && sub === 'node-addon-api') continue;
      assert.ok(
        bundledDeps.includes(sub),
        `bundled kernel dep '${dep}' has unbundled transitive dependency '${sub}'`,
      );
    }
  }

  // 4. Scan ALL compiled production JS modules under packages/kernel/dist (excluding compiled tests)
  const prodDistFiles = [
    ...globSync('*.js', { cwd: distDir }),
    ...globSync('packages/kernel/src/**/*.js', { cwd: distDir }),
    ...globSync('packages/shared/src/**/*.js', { cwd: distDir }),
  ].map((rel) => path.join(distDir, rel));

  assert.ok(prodDistFiles.length > 20, `expected >20 compiled kernel dist files, found ${prodDistFiles.length}`);

  const violations: string[] = [];
  for (const file of prodDistFiles) {
    for (const spec of collectSpecifiers(parser, file)) {
      if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')) continue;
      if (NODE_BUILTINS.has(spec)) continue;
      const pkg = barePackageName(spec);
      if (!allowedBarePackages.has(pkg)) {
        violations.push(`${path.relative(distDir, file)} -> '${spec}' (package '${pkg}' not in install-mac.mjs KERNEL_BUNDLED_DEPS)`);
      }
    }
  }

  assert.deepEqual(violations, [], `Unbundled bare imports found in kernel dist:\n${violations.join('\n')}`);
});
