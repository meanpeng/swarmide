import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import fs, { globSync, readFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { KernelDatabase, SCHEMA_VERSION } from '../src/db/database';
import { kernelPkgDir } from './helpers/replay';

const PROD_GLOB = 'src/**/*.{ts,tsx,js,mjs,cjs,mts,cts,jsx}';
const PROD_EXCLUDE = ['**/*.test.*', '**/*.spec.*', '**/test/**', '**/*.d.ts', '**/generated/**'];
const NODE_BUILTINS = new Set<string>([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m.slice(5) : `node:${m}`)),
]);

interface OxcAstNode {
  type?: string;
  start?: number;
  source?: OxcAstNode | null;
  callee?: OxcAstNode | null;
  name?: string;
  arguments?: OxcAstNode[];
  moduleReference?: OxcAstNode | null;
  expression?: OxcAstNode | null;
  value?: unknown;
  [key: string]: unknown;
}

interface OxcParserModule {
  parseSync(filename: string, sourceText: string): { program: OxcAstNode; errors: unknown[] };
}

let cachedOxcParser: OxcParserModule | null = null;
function loadOxcParser(): OxcParserModule {
  if (!cachedOxcParser) {
    const repoPkg = path.resolve(kernelPkgDir(), '../../package.json');
    cachedOxcParser = createRequire(repoPkg)('oxc-parser') as OxcParserModule;
  }
  return cachedOxcParser;
}

function lineNumberAt(source: string, offset: number): number {
  let line = 1;
  const end = Math.min(Math.max(offset, 0), source.length);
  for (let i = 0; i < end; i++) if (source.charCodeAt(i) === 10) line++;
  return line;
}

function staticStringKey(node: OxcAstNode | undefined, computed: boolean): string | undefined {
  if (!node) return undefined;
  if (!computed) return node.type === 'Identifier' ? node.name : undefined;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral') {
    const exprs = node.expressions as OxcAstNode[] | undefined;
    const quasis = node.quasis as Array<{ value?: { cooked?: unknown } }> | undefined;
    if ((!exprs || exprs.length === 0) && quasis?.length === 1 && typeof quasis[0]?.value?.cooked === 'string') {
      return quasis[0].value.cooked;
    }
  }
  return undefined;
}

function memberKey(node: OxcAstNode | undefined): string | undefined {
  if (node?.type !== 'MemberExpression') return;
  return staticStringKey(node.property as OxcAstNode | undefined, Boolean(node.computed));
}

function collectSqlBoundaryViolations(rel: string, filePath: string, insideDb: boolean): string[] {
  const sqlMethods = new Set(['get', 'all', 'run']);
  const violations: string[] = [];
  collectModuleSpecifiers(filePath, (node, source) => {
    const location = () => `${rel}:${lineNumberAt(source, node.start ?? 0)}`;
    if ((node.type === 'Identifier' && node.name === 'bindDelegates') || (node.type === 'Literal' && node.value === 'bindDelegates')) {
      violations.push(`${location()} uses bindDelegates`);
    }
    if (insideDb) return;
    if (node.type === 'MemberExpression') {
      const object = node.object as OxcAstNode | undefined;
      const receiver = object?.type === 'Identifier' ? object.name : memberKey(object);
      const method = memberKey(node);
      if (method === 'kernelDb') {
        violations.push(`${location()} accesses kernelDb outside the db layer`);
      } else if (
        (receiver === 'kernelDb' && method !== undefined && sqlMethods.has(method)) ||
        (receiver === 'db' && method === 'prepare')
      ) {
        violations.push(`${location()} accesses ${receiver}.${method} outside the db layer`);
      }
    } else if (node.type === 'ObjectPattern') {
      const props = node.properties as OxcAstNode[] | undefined;
      for (const prop of props ?? []) {
        if (prop.type !== 'Property') continue;
        const key = staticStringKey(prop.key as OxcAstNode | undefined, Boolean(prop.computed));
        if (key === 'kernelDb') {
          violations.push(`${location()} destructures kernelDb outside the db layer`);
        }
      }
    }
  });
  return violations;
}

/**
 * Extract static `import`, `import type`, side-effect `import 'x'`, `export ... from`,
 * `export type ... from`, `import x = require('x')`, dynamic `import('x')`, TS `import('x').T`,
 * and `require('x')` specifiers using a real TypeScript/TSX AST parser (`oxc-parser`).
 */
function collectModuleSpecifiers(
  filePath: string,
  inspect?: (node: OxcAstNode, source: string) => void,
): Array<{ specifier: string; line: number }> {
  const source = readFileSync(filePath, 'utf8');
  const { program, errors } = loadOxcParser().parseSync(filePath, source);
  assert.equal(errors.length, 0, `AST parse errors in ${filePath}: ${JSON.stringify(errors)}`);

  const seen = new Set<string>();
  const out: Array<{ specifier: string; line: number }> = [];
  const push = (specifier: string, startOffset: number) => {
    const line = lineNumberAt(source, startOffset);
    const key = `${line}:${specifier}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ specifier, line });
    }
  };

  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const n = node as OxcAstNode;
    inspect?.(n, source);
    if (
      (n.type === 'ImportDeclaration' ||
        n.type === 'ExportNamedDeclaration' ||
        n.type === 'ExportAllDeclaration' ||
        n.type === 'ImportExpression' ||
        n.type === 'TSImportType') &&
      n.source?.type === 'Literal' &&
      typeof n.source.value === 'string'
    ) {
      push(n.source.value, n.start ?? n.source.start ?? 0);
    } else if (
      n.type === 'TSImportEqualsDeclaration' &&
      n.moduleReference?.type === 'TSExternalModuleReference' &&
      n.moduleReference.expression?.type === 'Literal' &&
      typeof n.moduleReference.expression.value === 'string'
    ) {
      push(n.moduleReference.expression.value, n.start ?? 0);
    } else if (
      n.type === 'CallExpression' &&
      n.callee?.type === 'Identifier' &&
      n.callee.name === 'require' &&
      n.arguments?.[0]?.type === 'Literal' &&
      typeof n.arguments[0].value === 'string'
    ) {
      push(n.arguments[0].value, n.start ?? 0);
    }
    for (const [key, val] of Object.entries(n)) {
      if (key === 'start' || key === 'end' || key === 'type' || key === 'raw') continue;
      if (val && typeof val === 'object') walk(val);
    }
  };

  walk(program);
  return out;
}

function buildWorkspaceExportsMap(packageDirs: readonly string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const dir of packageDirs) {
    const pkgPath = path.join(dir, 'package.json');
    if (!fs.existsSync(pkgPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      name?: string;
      exports?: Record<string, string | Record<string, string>>;
      main?: string;
    };
    if (!pkg.name) continue;
    if (pkg.exports && typeof pkg.exports === 'object') {
      for (const [subpath, target] of Object.entries(pkg.exports)) {
        const relTarget = typeof target === 'string' ? target : (target?.types ?? target?.import ?? target?.default);
        if (typeof relTarget !== 'string') continue;
        const spec = subpath === '.' ? pkg.name : `${pkg.name}/${subpath.replace(/^\.\//, '')}`;
        map.set(spec, path.resolve(dir, relTarget));
      }
    } else if (typeof pkg.main === 'string') {
      map.set(pkg.name, path.resolve(dir, pkg.main));
    }
  }
  return map;
}

const ESM_EXT_MAP: Readonly<Record<string, readonly string[]>> = {
  '.js': ['.ts', '.tsx', '.js'],
  '.jsx': ['.tsx', '.ts', '.jsx'],
  '.mjs': ['.mts', '.mjs'],
  '.cjs': ['.cts', '.cjs'],
};

function resolveTsSourceTarget(
  fromFile: string,
  specifier: string,
  fileSet: ReadonlySet<string>,
  workspaceExports: ReadonlyMap<string, string>,
): string | null {
  const wsTarget = workspaceExports.get(specifier);
  if (wsTarget && fileSet.has(wsTarget)) return wsTarget;

  if (!specifier.startsWith('.')) return null;
  const rawBase = path.resolve(path.dirname(fromFile), specifier);
  const candidates: string[] = [rawBase];

  // TypeScript ESM extension remapping: `./foo.js` -> `./foo.ts` / `./foo.tsx`, etc.
  const ext = path.extname(rawBase).toLowerCase();
  const mappedExts = ESM_EXT_MAP[ext];
  if (mappedExts) {
    const stem = rawBase.slice(0, -ext.length);
    for (const alt of mappedExts) candidates.push(`${stem}${alt}`);
  } else {
    candidates.push(
      `${rawBase}.ts`,
      `${rawBase}.tsx`,
      `${rawBase}.mts`,
      `${rawBase}.cts`,
      `${rawBase}.js`,
      `${rawBase}.mjs`,
      path.join(rawBase, 'index.ts'),
      path.join(rawBase, 'index.tsx'),
      path.join(rawBase, 'index.mts'),
    );
  }
  for (const c of candidates) {
    if (fileSet.has(c)) return c;
  }
  return null;
}

function findStaticImportCycles(packageDirs: readonly string[], baseDir: string): { selfLoops: string[]; cycles: string[][] } {
  const files: string[] = [];
  for (const dir of packageDirs) {
    for (const rel of globSync(PROD_GLOB, { cwd: dir, exclude: PROD_EXCLUDE })) {
      files.push(path.join(dir, rel));
    }
  }
  const fileSet = new Set(files);
  const workspaceExports = buildWorkspaceExportsMap(packageDirs);
  const adj = new Map<string, string[]>();
  const selfLoops: string[] = [];

  for (const f of files) {
    const deps = new Set<string>();
    for (const imp of collectModuleSpecifiers(f)) {
      const target = resolveTsSourceTarget(f, imp.specifier, fileSet, workspaceExports);
      if (!target) continue;
      if (target === f) selfLoops.push(`${path.relative(baseDir, f)}:${imp.line}`);
      else deps.add(target);
    }
    adj.set(f, [...deps]);
  }

  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const strongConnect = (v: string) => {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1) {
        cycles.push(comp.map((p) => path.relative(baseDir, p)).sort());
      }
    }
  };

  for (const f of files) if (!indices.has(f)) strongConnect(f);
  return { selfLoops, cycles };
}

test('runtime imports respect the desktop/kernel process boundary', async () => {
  const kernelDir = kernelPkgDir();
  const desktopDir = path.resolve(kernelDir, '../../apps/desktop');
  const loadDesktopDependency = createRequire(path.join(desktopDir, 'package.json'));
  const { build } = loadDesktopDependency('esbuild') as typeof import('esbuild');
  const boundaries = [
    { dir: kernelDir, forbiddenDir: desktopDir, packages: ['electron', '@swarmide/desktop'] },
    { dir: desktopDir, forbiddenDir: kernelDir, packages: ['@swarmide/kernel'] },
  ];

  for (const { dir, forbiddenDir, packages } of boundaries) {
    const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const name of packages) {
        assert.equal(manifest[field]?.[name], undefined, `${manifest.name} must not declare ${name}`);
      }
    }
    const sources = globSync(PROD_GLOB, { cwd: dir, exclude: PROD_EXCLUDE });
    assert.ok(sources.length > 0, `No sources scanned in ${dir}`);
    await build({
      absWorkingDir: dir,
      entryPoints: sources,
      outdir: 'unused',
      bundle: true,
      write: false,
      logLevel: 'silent',
      plugins: [
        {
          name: 'process-boundary',
          setup(context) {
            context.onResolve({ filter: /.*/ }, ({ kind, path: specifier, importer, resolveDir }) => {
              if (kind === 'entry-point') return;
              const forbiddenPackage = packages.some((name) => specifier === name || specifier.startsWith(`${name}/`));
              const target = path.resolve(resolveDir, specifier);
              const forbiddenPath =
                (specifier.startsWith('.') || path.isAbsolute(specifier)) &&
                (target === forbiddenDir || target.startsWith(forbiddenDir + path.sep));
              if (forbiddenPackage || forbiddenPath) {
                return {
                  errors: [
                    {
                      text: `${importer} crosses the process boundary via ${specifier}. Communicate only through @swarmide/shared RPC contracts.`,
                    },
                  ],
                };
              }
              return { external: true };
            });
          },
        },
      ],
    });
  }
});

test('@swarmide/shared stays pure (no kernel, desktop, electron, or Node built-in imports)', () => {
  const kernelDir = kernelPkgDir();
  const repoDir = path.resolve(kernelDir, '../..');
  const sharedDir = path.join(repoDir, 'packages/shared');
  const manifest = JSON.parse(readFileSync(path.join(sharedDir, 'package.json'), 'utf8'));
  const forbiddenPkgs = ['@swarmide/kernel', '@swarmide/desktop', 'electron'];
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const pkg of forbiddenPkgs) {
      assert.equal(manifest[field]?.[pkg], undefined, `@swarmide/shared must not declare ${pkg} in ${field}`);
    }
  }

  const sources = globSync(PROD_GLOB, { cwd: sharedDir, exclude: PROD_EXCLUDE });
  assert.ok(sources.length > 0, 'No production sources found in packages/shared');
  const violations: string[] = [];
  for (const rel of sources) {
    const abs = path.join(sharedDir, rel);
    for (const imp of collectModuleSpecifiers(abs)) {
      const s = imp.specifier;
      const isNode = s.startsWith('node:') || NODE_BUILTINS.has(s);
      const isForbiddenPkg = forbiddenPkgs.some((p) => s === p || s.startsWith(`${p}/`));
      const escapesShared =
        (s.startsWith('.') || path.isAbsolute(s)) && !path.resolve(path.dirname(abs), s).startsWith(sharedDir + path.sep);
      if (isNode || isForbiddenPkg || escapesShared) {
        violations.push(`packages/shared/${rel}:${imp.line} imports '${s}'`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `[shared-purity] @swarmide/shared must remain runtime-agnostic (zero Node/Electron/kernel/desktop imports).\nViolations:\n${violations.join('\n')}\nFix: keep runtime helpers in packages/kernel or apps/desktop and keep only pure contracts/types/helpers in packages/shared.`,
  );
});

test('production code in @swarmide/shared and @swarmide/kernel has zero circular dependencies (value + type imports)', () => {
  const kernelDir = kernelPkgDir();
  const repoDir = path.resolve(kernelDir, '../..');
  const roots = [path.join(repoDir, 'packages/shared'), kernelDir];
  const { selfLoops, cycles } = findStaticImportCycles(roots, repoDir);

  assert.deepEqual(
    { selfLoops, cycles },
    { selfLoops: [], cycles: [] },
    `[zero-cycles] Circular imports are forbidden in production sources (including type-only, .js ESM, and workspace self-import edges).\nCycles found:\n${cycles.map((c) => `  - ${c.join(' <-> ')}`).join('\n')}\nFix: extract shared interfaces/helpers into a lower leaf module (e.g. context.ts, util/*, or a port interface) so dependencies form a DAG.`,
  );
});

test('cycle detector catches side-effect imports, explicit .js ESM extension cycles, and workspace self-import cycles (negative regression)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-cycle-neg-'));
  try {
    const pkgDir = path.join(tmpDir, 'pkg');
    fs.mkdirSync(path.join(pkgDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@swarmide/test-cycle',
        exports: { '.': './src/index.ts' },
      }),
    );
    // 1. Explicit Node ESM .js extension type-only cycle
    fs.writeFileSync(path.join(pkgDir, 'src/a.ts'), "import type { B } from './b.js';\nexport interface A { b?: B }\n");
    fs.writeFileSync(path.join(pkgDir, 'src/b.ts'), "import type { A } from './a.js';\nexport interface B { a?: A }\n");
    // 2. Workspace self-import cycle through package exports entry
    fs.writeFileSync(path.join(pkgDir, 'src/index.ts'), "export { leaf } from './leaf.js';\nexport type RootType = string;\n");
    fs.writeFileSync(
      path.join(pkgDir, 'src/leaf.ts'),
      "import type { RootType } from '@swarmide/test-cycle';\nexport const leaf = (x: RootType) => x;\n",
    );
    // 3. Side-effect import followed immediately by a named import on the next line (must never be swallowed!)
    fs.writeFileSync(
      path.join(pkgDir, 'src/se-a.ts'),
      "import './se-b.js';\nimport { seLeaf } from './se-leaf.js';\nexport const seA = seLeaf;\n",
    );
    fs.writeFileSync(path.join(pkgDir, 'src/se-b.ts'), "import { seA } from './se-a.js';\nexport const seB = seA;\n");
    fs.writeFileSync(path.join(pkgDir, 'src/se-leaf.ts'), 'export const seLeaf = 1;\n');
    // 4. Template literal interpolation containing `{` inside a string literal followed by re-export
    fs.writeFileSync(
      path.join(pkgDir, 'src/tpl-a.ts'),
      "export const text = `${JSON.stringify({ text: '{' })}`;\nexport { tplB } from './tpl-b.js';\n",
    );
    fs.writeFileSync(path.join(pkgDir, 'src/tpl-b.ts'), "import { text } from './tpl-a.js';\nexport const tplB = text;\n");

    const { cycles } = findStaticImportCycles([pkgDir], tmpDir);
    assert.equal(cycles.length, 4, `Expected 4 detected cycles, got: ${JSON.stringify(cycles)}`);
    assert.ok(cycles.some((c) => c.includes('pkg/src/a.ts') && c.includes('pkg/src/b.ts')));
    assert.ok(cycles.some((c) => c.includes('pkg/src/index.ts') && c.includes('pkg/src/leaf.ts')));
    assert.ok(cycles.some((c) => c.includes('pkg/src/se-a.ts') && c.includes('pkg/src/se-b.ts')));
    assert.ok(cycles.some((c) => c.includes('pkg/src/tpl-a.ts') && c.includes('pkg/src/tpl-b.ts')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('kernel db layer has zero reverse dependencies on orchestrator, experience, or talent domains', () => {
  const kernelDir = kernelPkgDir();
  const dbDir = path.join(kernelDir, 'src/db');
  const forbiddenDirs = ['orchestrator', 'experience', 'talent'].map((d) => path.join(kernelDir, 'src', d));
  const dbSources = globSync('**/*.ts', { cwd: dbDir, exclude: ['**/*.d.ts'] });
  assert.ok(dbSources.length > 0, 'No files found in packages/kernel/src/db');

  const violations: string[] = [];
  for (const rel of dbSources) {
    const abs = path.join(dbDir, rel);
    for (const imp of collectModuleSpecifiers(abs)) {
      if (!imp.specifier.startsWith('.')) continue;
      const target = path.resolve(path.dirname(abs), imp.specifier);
      if (forbiddenDirs.some((dir) => target === dir || target.startsWith(dir + path.sep))) {
        violations.push(`packages/kernel/src/db/${rel}:${imp.line} imports '${imp.specifier}'`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `[db-layering] packages/kernel/src/db/** must not depend on orchestrator/, experience/, or talent/.\nViolations:\n${violations.join('\n')}\nFix: pass computed keys/values as parameters from the service layer, or move pure helpers into packages/kernel/src/util/.`,
  );
});

test('experience and talent domains do not import orchestrator modules', () => {
  const src = path.join(kernelPkgDir(), 'src');
  const orchestrator = path.join(src, 'orchestrator');
  const violations: string[] = [];
  for (const domain of ['experience', 'talent']) {
    const files = globSync(`${domain}/**/*.{ts,tsx}`, { cwd: src, exclude: PROD_EXCLUDE });
    assert.ok(files.length, `No source files scanned in ${domain}`);
    for (const rel of files) {
      const file = path.join(src, rel);
      for (const { specifier, line } of collectModuleSpecifiers(file)) {
        const target = path.resolve(path.dirname(file), specifier);
        if (target === orchestrator || target.startsWith(orchestrator + path.sep)) {
          violations.push(`${rel}:${line} imports '${specifier}'`);
        }
      }
    }
  }
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('kernel SQL stays in the db layer and Store delegates are explicit', () => {
  const kernelDir = kernelPkgDir();
  const violations: string[] = [];
  for (const rel of globSync(PROD_GLOB, { cwd: kernelDir, exclude: PROD_EXCLUDE })) {
    const insideDb = rel.startsWith('src/db/');
    if (insideDb && rel !== 'src/db/store.ts') continue;
    violations.push(...collectSqlBoundaryViolations(rel, path.join(kernelDir, rel), insideDb));
  }
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('SQL boundary guard catches dot, bracket, template, and destructured kernelDb bypasses (negative regression)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-sql-guard-'));
  try {
    const sample = path.join(tmpDir, 'bypass.ts');
    fs.writeFileSync(
      sample,
      [
        'export function bypass(store: any) {',
        "  const a = store['kernelDb'];",
        '  const b = store[`kernelDb`];',
        '  const c = store.kernelDb;',
        '  const { kernelDb } = store;',
        "  const { ['kernelDb']: d } = store;",
        '  return [a, b, c, kernelDb, d];',
        '}',
      ].join('\n'),
    );
    const hits = collectSqlBoundaryViolations('src/orchestrator/bypass.ts', sample, false);
    assert.equal(hits.length, 5, `Expected 5 kernelDb bypass violations, got: ${JSON.stringify(hits)}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('orchestrator uses adapter capabilities without concrete adapter dependencies', () => {
  const src = path.join(kernelPkgDir(), 'src');
  // Orchestrator may only see the adapter port: the KernelAdapter contract and the approval payload shape.
  // Everything else under adapters/ (engines, sandboxes, homes, quota probes, ...) is a concrete implementation;
  // engine-neutral helpers live in util/, concrete behaviour is injected from kernel.ts.
  const adaptersDir = path.join(src, 'adapters');
  const adapterPorts = new Set(['types', 'approval-raw'].map((name) => path.join(adaptersDir, name)));
  const concreteTypes = /\b(?:AgyAdapter|ClaudeCodeAdapter|CodexAdapter)\b/;
  const files = globSync('orchestrator/**/*.{ts,tsx}', { cwd: src, exclude: PROD_EXCLUDE });
  const violations: string[] = [];
  assert.ok(files.length, 'No orchestrator source files scanned');
  for (const rel of files) {
    const file = path.join(src, rel);
    const imports = collectModuleSpecifiers(file, (node, source) => {
      if (node.type !== 'BinaryExpression' || node.operator !== 'instanceof') return;
      const right = node.right as OxcAstNode & { end: number };
      if (concreteTypes.test(source.slice(right.start, right.end))) {
        violations.push(`${rel}:${lineNumberAt(source, node.start ?? 0)} uses instanceof with a concrete adapter`);
      }
    });
    for (const { specifier, line } of imports) {
      const target = path.resolve(path.dirname(file), specifier).replace(/\.(?:[cm]?[jt]s|[jt]sx)$/, '');
      const inAdapters = target === adaptersDir || target.startsWith(adaptersDir + path.sep);
      if (inAdapters && !adapterPorts.has(target))
        violations.push(`${rel}:${line} imports '${specifier}' (only adapters/{types,approval-raw} are ports)`);
    }
  }
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('production code never updates board_events or a board payload in place', () => {
  const kernelDir = kernelPkgDir();
  const violations: string[] = [];
  for (const rel of globSync(PROD_GLOB, { cwd: kernelDir, exclude: PROD_EXCLUDE })) {
    const file = path.join(kernelDir, rel);
    const source = readFileSync(file, 'utf8');
    if (/\bUPDATE\s+(?:OR\s+\w+\s+)?["`\[]?board_events\b/i.test(source)) {
      violations.push(`${rel} updates board_events directly`);
    }
    collectModuleSpecifiers(file, (node, source) => {
      const member = node.callee;
      if (node.type !== 'CallExpression' || member?.type !== 'MemberExpression') return;
      const property = member.property as OxcAstNode | undefined;
      if (property?.name === 'updateEventPayload' || property?.value === 'updateEventPayload') {
        violations.push(`${rel}:${lineNumberAt(source, node.start ?? 0)} updates a board payload directly`);
      }
    });
  }
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('zero legacy compatibility regression and fresh DB sqlite_master matches schema.sql', () => {
  const kernelDir = kernelPkgDir();
  const dbTs = readFileSync(path.join(kernelDir, 'src/db/database.ts'), 'utf8');
  for (const banned of [
    'ALTER TABLE',
    'KNOWN_LEGACY',
    'LEGACY_PATCH_TABLES',
    'legacy_source_key',
    'cleanupLegacyBrainstorms',
    'migrateTalentColumns',
  ]) {
    assert.equal(
      dbTs.includes(banned),
      false,
      `[no-legacy-backflow] packages/kernel/src/db/database.ts must not contain '${banned}'. Schema changes must go directly into schema.sql with a schema version bump and external migration script.`,
    );
  }

  const boardRepoTs = readFileSync(path.join(kernelDir, 'src/db/board-queue-repo.ts'), 'utf8');
  assert.equal(
    boardRepoTs.includes('board_seq_floor'),
    false,
    `[no-legacy-backflow] packages/kernel/src/db/board-queue-repo.ts must not query 'board_seq_floor'.`,
  );

  const expServiceTs = readFileSync(path.join(kernelDir, 'src/experience/service.ts'), 'utf8');
  assert.equal(
    /backfillRepoKey|backfillMirrorRepoKey/.test(expServiceTs),
    false,
    `[no-legacy-backflow] packages/kernel/src/experience/service.ts must not backfill repo_key on read paths; stamp repo_key at write time or via scripts/migrate/.`,
  );

  const mcpToolsTs = readFileSync(path.join(kernelDir, 'src/mcp/tools.ts'), 'utf8');
  assert.equal(
    mcpToolsTs.includes('draft_field_record'),
    false,
    `[no-legacy-backflow] packages/kernel/src/mcp/tools.ts must not reintroduce removed legacy tool 'draft_field_record'.`,
  );

  assert.equal(
    fs.existsSync(path.join(kernelDir, 'src/orchestrator/orchestrator.ts')),
    false,
    `[no-legacy-backflow] packages/kernel/src/orchestrator/orchestrator.ts legacy alias must stay deleted; import Coordinator from ./coordinator.`,
  );

  assert.equal(fs.existsSync(path.join(kernelDir, 'src/roster/roster.ts')), false, 'The retired roster.md source must stay removed.');

  // Verify zero synchronous `execFileSync('git', ...)` calls remain in kernel production sources
  const syncGitViolations: string[] = [];
  for (const rel of globSync(PROD_GLOB, { cwd: kernelDir, exclude: PROD_EXCLUDE })) {
    const src = readFileSync(path.join(kernelDir, rel), 'utf8');
    if (/execFileSync\(\s*['"]git['"]/.test(src)) syncGitViolations.push(`packages/kernel/${rel}`);
  }
  assert.deepEqual(
    syncGitViolations,
    [],
    `[no-sync-git] Kernel production code must not call execFileSync('git', ...); use async gitExec() instead.\nViolations:\n${syncGitViolations.join('\n')}`,
  );

  const schemaSql = readFileSync(path.join(kernelDir, 'src/db/schema.sql'), 'utf8');
  const actual = new KernelDatabase(':memory:');
  const expected = new DatabaseSync(':memory:');
  const objects = 'SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name';
  try {
    expected.exec(schemaSql);
    assert.equal(actual.getMeta('schema_version'), SCHEMA_VERSION);
    assert.equal(SCHEMA_VERSION, '9');
    assert.deepEqual(
      actual.all(objects).map((row) => ({ ...row })),
      expected
        .prepare(objects)
        .all()
        .map((row) => ({ ...row })),
    );
  } finally {
    expected.close();
    actual.close();
  }
});

/** Strips `--` line comments and collapses whitespace so only the DDL itself is compared. */
const normalizeDdl = (sql: string) =>
  sql
    .replace(/--[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .trim();

test('live schema.sql is frozen as scripts/migrate/schema-v<SCHEMA_VERSION>.sql (edit = bump + freeze)', () => {
  const kernelDir = kernelPkgDir();
  const frozenRel = `scripts/migrate/schema-v${SCHEMA_VERSION}.sql`;
  const frozenPath = path.resolve(kernelDir, '../..', frozenRel);
  assert.ok(
    fs.existsSync(frozenPath),
    `[schema-freeze] ${frozenRel} is missing. After changing schema.sql, bump SCHEMA_VERSION and copy schema.sql to scripts/migrate/schema-v<new>.sql.`,
  );
  assert.equal(
    normalizeDdl(readFileSync(path.join(kernelDir, 'src/db/schema.sql'), 'utf8')),
    normalizeDdl(readFileSync(frozenPath, 'utf8')),
    `[schema-freeze] packages/kernel/src/db/schema.sql differs from frozen ${frozenRel}. Never edit a frozen schema; bump SCHEMA_VERSION and freeze the new DDL as a new schema-v<N>.sql instead.`,
  );
  assert.equal(normalizeDdl('CREATE TABLE a (x INT); -- note\n\n  -- header\n'), 'CREATE TABLE a (x INT);');
});
