import * as esbuild from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

await esbuild.build({
  entryPoints: [path.join(rootDir, 'src/main/index.ts')],
  outfile: path.join(rootDir, 'dist/main/index.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['electron'],
  sourcemap: true,
});

await esbuild.build({
  entryPoints: [path.join(rootDir, 'src/preload/index.ts')],
  outfile: path.join(rootDir, 'dist/preload/index.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
  sourcemap: true,
});

console.log('[build-electron] Built main/index.js and preload/index.cjs');
