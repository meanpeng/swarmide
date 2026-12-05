import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { kernelPkgDir } from './helpers/replay';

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
    const sources = globSync('src/**/*.{ts,tsx,js,mjs,cjs,mts,cts,jsx}', {
      cwd: dir,
      exclude: ['**/*.test.*', '**/*.spec.*', '**/test/**', '**/*.d.ts'],
    });
    assert.ok(sources.length > 0, `No sources scanned in ${dir}`);
    await build({
      absWorkingDir: dir,
      entryPoints: sources,
      outdir: 'unused',
      bundle: true,
      write: false,
      logLevel: 'silent',
      plugins: [{
        name: 'process-boundary',
        setup(context) {
          context.onResolve({ filter: /.*/ }, ({ kind, path: specifier, importer, resolveDir }) => {
            if (kind === 'entry-point') return;
            const forbiddenPackage = packages.some((name) => specifier === name || specifier.startsWith(`${name}/`));
            const target = path.resolve(resolveDir, specifier);
            const forbiddenPath = (specifier.startsWith('.') || path.isAbsolute(specifier)) &&
              (target === forbiddenDir || target.startsWith(forbiddenDir + path.sep));
            if (forbiddenPackage || forbiddenPath) {
              return { errors: [{ text: `${importer} crosses the process boundary via ${specifier}` }] };
            }
            return { external: true };
          });
        },
      }],
    });
  }
});
