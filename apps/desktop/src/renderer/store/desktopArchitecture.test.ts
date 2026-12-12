import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Static boundary guards for the desktop renderer. Layering is one-way:
 *   components/ -> store/ -> (kernel client, lib)
 *   components/ui/ is a leaf design system (no store, no feature components).
 */
const RENDERER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'test' && dir === RENDERER_DIR) continue;
      out.push(...listSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

const rel = (file: string) => path.relative(RENDERER_DIR, file).split(path.sep).join('/');
const productionFiles = listSourceFiles(RENDERER_DIR).map((file) => ({ file, rel: rel(file), src: fs.readFileSync(file, 'utf8') }));

// from-imports/re-exports, side-effect imports (`import './x'`) and dynamic imports.
const IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]|(?:^|\n)\s*import\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
const NAMED_IMPORT_RE = /(?:^|\n)\s*import\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s+['"]([^'"]+)['"]/g;

/** Resolves an import specifier to a renderer-relative path, or null for packages. */
function resolveImport(fromRel: string, spec: string): string | null {
  if (spec.startsWith('@/')) return path.posix.normalize(spec.slice(2));
  if (!spec.startsWith('.')) return null;
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
}

function importsOf(fromRel: string, src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2] ?? m[3];
    const resolved = spec ? resolveImport(fromRel, spec) : null;
    if (resolved) out.push(resolved);
  }
  return out;
}

/** True if the file imports the whole-store `useSwarm` hook (directly or aliased) from store/. */
function importsWholeStoreHook(fromRel: string, src: string): boolean {
  for (const m of src.matchAll(NAMED_IMPORT_RE)) {
    const target = resolveImport(fromRel, m[2]!);
    if (!target?.startsWith('store/')) continue;
    const names = m[1]!.split(',').map((n) =>
      n
        .trim()
        .replace(/^type\s+/, '')
        .split(/\s+as\s+/)[0]!
        .trim(),
    );
    if (names.includes('useSwarm')) return true;
  }
  return /\bimport\s*\*\s*as\s+[\w$]+\s+from\s+['"][^'"]*SwarmContext['"]/.test(src) && /\.useSwarm\s*\(/.test(src);
}

const isView = (r: string) => r === 'App.tsx' || r.startsWith('components/');
/** Only store/ (actions, slices, controllers) and kernel/ (the client itself) may touch the raw kernel client. */
const mayUseRawClient = (r: string) => r.startsWith('store/') || r.startsWith('kernel/');

/** Drops block and line comments so prose mentioning `client.call('…')` is not flagged. */
const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\'"`])\/\/.*$/gm, '$1');
/** `Foo.prototype.bar.call(...)` is Function.prototype.call, not a kernel RPC. */
const PROTOTYPE_CALL_RE = /\b[A-Z][\w$]*\.prototype(?:\.[\w$]+)+\s*\.call\b/g;
/**
 * Any access to a `call` member — `x.call(`, `x?.call(`, `x!.call<…>(`, `x['call']`, or destructuring
 * `{ call } = x` — whatever the arguments (string literal, variable, spread). Without type info the
 * guard is deliberately broad: outside store/ the only legitimate `.call` is the prototype idiom above.
 */
const DIRECT_RPC_RE = /(?:\?\.|!\.|\.)\s*call\b|\[\s*['"`]call['"`]\s*\]|\{[^{}]*\bcall\b[^{}]*\}\s*=[^=>]/;
const hasDirectRpc = (src: string) => DIRECT_RPC_RE.test(stripComments(src).replace(PROTOTYPE_CALL_RE, ''));
const DIRECT_CLIENT_EVENT_RE =
  /(?:\bclient\s*(?:\?\.|!\.|\.)on\s*(?:<[^>]*>)?\(\s*['"`]|\.on\s*(?:<[^>]*>)?\(\s*['"`][^'"`]*\/[^'"`]*['"`])/;

describe('desktop renderer architecture guards', () => {
  it('scans a non-trivial set of production files', () => {
    expect(productionFiles.length).toBeGreaterThan(50);
    expect(productionFiles.some((f) => f.rel === 'store/SwarmStore.ts')).toBe(true);
  });

  it('store/ never imports from components/ (dependency must point components -> store)', () => {
    const violations = productionFiles
      .filter((f) => f.rel.startsWith('store/'))
      .flatMap((f) =>
        importsOf(f.rel, f.src)
          .filter((t) => t.startsWith('components/'))
          .map((t) => `${f.rel} -> ${t}`),
      );
    expect(
      violations,
      'store/ must not depend on components/. Move shared types/helpers into store/ (e.g. store/timelineTypes.ts) or lib/, and mount UI providers (TooltipProvider, ...) in App.tsx.',
    ).toEqual([]);
  });

  it('components/ui/ stays a leaf design system (no store/ or feature-component imports)', () => {
    const violations = productionFiles
      .filter((f) => f.rel.startsWith('components/ui/'))
      .flatMap((f) =>
        importsOf(f.rel, f.src)
          .filter((t) => t.startsWith('store/') || (t.startsWith('components/') && !t.startsWith('components/ui/')))
          .map((t) => `${f.rel} -> ${t}`),
      );
    expect(violations, 'components/ui/ primitives must not reach into store/ or feature components; pass data in via props.').toEqual([]);
  });

  it('production views never subscribe to the whole store via useSwarm()', () => {
    const violations = productionFiles
      .filter((f) => isView(f.rel) || f.rel.startsWith('lib/'))
      .filter((f) => importsWholeStoreHook(f.rel, f.src) || /\buseSwarm\s*\(\s*\)/.test(f.src))
      .map((f) => f.rel);
    expect(
      violations,
      'useSwarm() re-renders on every store change. Use useSwarmSelector / useShallowSwarm for state and useSwarmActions() for actions.',
    ).toEqual([]);
  });

  it('scans every renderer dir outside store/ and kernel/ (views and lib/) for direct RPCs', () => {
    const scanned = new Set(productionFiles.filter((f) => !mayUseRawClient(f.rel)).map((f) => f.rel.split('/')[0]));
    for (const dir of ['App.tsx', 'components', 'lib']) expect(scanned.has(dir)).toBe(true);
  });

  it('no renderer file outside store/ calls kernel RPCs or subscribes to client.on() directly', () => {
    const directRpc = productionFiles.filter((f) => !mayUseRawClient(f.rel) && hasDirectRpc(f.src)).map((f) => f.rel);
    expect(
      directRpc,
      'Only store/ may call client.call(...). Use useSwarmControllers() for feature-local RPCs or useSwarmActions() for shared store state (add a typed wrapper in store/controllers/ if missing).',
    ).toEqual([]);
    const directEvents = productionFiles
      .filter((f) => !mayUseRawClient(f.rel) && DIRECT_CLIENT_EVENT_RE.test(stripComments(f.src)))
      .map((f) => f.rel);
    expect(
      directEvents,
      "Views must not subscribe to kernel events via client.on('...') directly. Use typed subscribers on useSwarmControllers() instead.",
    ).toEqual([]);
  });

  it('the import scanner detects the patterns it guards against', () => {
    expect(importsOf('store/x.ts', "import type { A } from '../components/timeline/foo';")).toEqual(['components/timeline/foo']);
    expect(importsOf('store/x.ts', "import { B } from '@/components/ui';")).toEqual(['components/ui']);
    expect(importsOf('store/x.ts', "export * from './taskState';")).toEqual(['store/taskState']);
    expect(importsOf('store/x.ts', "const m = await import('../components/Lazy');")).toEqual(['components/Lazy']);
    expect(importsOf('store/x.ts', "import '../components/sideEffect';")).toEqual(['components/sideEffect']);
    expect(importsOf('store/x.ts', "import {\n  a,\n  b,\n} from '../components/multi';")).toEqual(['components/multi']);
    expect(importsOf('store/x.ts', "import React from 'react';")).toEqual([]);
    expect(importsWholeStoreHook('components/X.tsx', "import { useSwarm as useAll } from '../store/SwarmContext';")).toBe(true);
    expect(importsWholeStoreHook('components/X.tsx', "import { useSwarmActions, useSwarm } from '@/store/SwarmContext';")).toBe(true);
    expect(importsWholeStoreHook('components/X.tsx', "import * as S from '../store/SwarmContext';\nS.useSwarm();")).toBe(true);
    expect(importsWholeStoreHook('components/X.tsx', "import { useSwarmSelector, useSwarmActions } from '../store/SwarmContext';")).toBe(
      false,
    );
    expect(hasDirectRpc("client.call('task/get', {})")).toBe(true);
    expect(hasDirectRpc('client.call(method, params)')).toBe(true);
    expect(hasDirectRpc("client?.call<'task/get'>(m, p)")).toBe(true);
    expect(hasDirectRpc('getState().client!.call(m)')).toBe(true);
    expect(hasDirectRpc("client['call']('task/get', {})")).toBe(true);
    expect(hasDirectRpc('client[`call`](m)')).toBe(true);
    expect(hasDirectRpc('const { call } = client;')).toBe(true);
    expect(hasDirectRpc('client\n  .call(m)')).toBe(true);
    expect(hasDirectRpc('Object.prototype.hasOwnProperty.call(o, k)')).toBe(false);
    expect(hasDirectRpc("// see client.call('x')\nconst a = 1;")).toBe(false);
    expect(hasDirectRpc('const recall = callback(); const x = { call: 1 };')).toBe(false);
    expect(DIRECT_CLIENT_EVENT_RE.test("client.on('terminal/output', fn)")).toBe(true);
    expect(DIRECT_CLIENT_EVENT_RE.test("c.on('merge/checkUpdated', fn)")).toBe(true);
    expect(DIRECT_CLIENT_EVENT_RE.test("editor.on('update', fn)")).toBe(false);
  });
});
