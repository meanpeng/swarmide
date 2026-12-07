#!/usr/bin/env node
// Generate full Codex app-server TS bindings into a temporary directory for protocol-drift inspection.
// Runtime code imports the slim hand-maintained subset in packages/shared/src/codex-protocol.ts.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MARKER = '.swarmide-codex-snapshot';
const codex = process.env.CODEX_BIN || path.join(os.homedir(), '.npm-global/bin/codex');

function resolveSafeOutputDir(rawArg) {
  const tmpRoot = fs.realpathSync(os.tmpdir());
  if (!rawArg) {
    return fs.mkdtempSync(path.join(tmpRoot, 'codex-ts-'));
  }
  const resolved = path.resolve(rawArg);
  const parentReal = fs.existsSync(path.dirname(resolved))
    ? fs.realpathSync(path.dirname(resolved))
    : path.dirname(resolved);
  const canonical = path.join(parentReal, path.basename(resolved));
  const insideTmp = canonical.startsWith(tmpRoot + path.sep);

  if (!insideTmp) {
    if (fs.existsSync(canonical)) {
      const entries = fs.readdirSync(canonical);
      const owned = entries.length === 0 || fs.existsSync(path.join(canonical, MARKER));
      if (!owned) {
        console.error(
          `[gen:codex] Refusing to delete non-empty directory outside ${tmpRoot}: ${canonical}\n` +
          `Pass a path inside ${tmpRoot}, an empty directory, or omit the argument to create a fresh temp dir.`,
        );
        process.exit(1);
      }
    }
  }
  if (canonical === tmpRoot || canonical === path.parse(canonical).root || canonical === os.homedir()) {
    console.error(`[gen:codex] Refusing unsafe output path: ${canonical}`);
    process.exit(1);
  }
  return canonical;
}

const out = resolveSafeOutputDir(process.argv[2]);
const version = execFileSync(codex, ['--version'], { encoding: 'utf8' }).trim();
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
execFileSync(codex, ['app-server', 'generate-ts', '--out', out], { stdio: 'inherit' });
fs.writeFileSync(path.join(out, 'VERSION'), `${version}\n`);
fs.writeFileSync(path.join(out, MARKER), `${version}\n`);
console.log(`generated Codex protocol snapshot (${version}) -> ${out}`);
