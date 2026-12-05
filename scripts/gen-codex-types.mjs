#!/usr/bin/env node
// Generate full Codex app-server TS bindings into a temporary directory for protocol-drift inspection.
// Runtime code imports the slim hand-maintained subset in packages/shared/src/codex-protocol.ts.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const codex = process.env.CODEX_BIN || path.join(os.homedir(), '.npm-global/bin/codex');
const out = process.argv[2] ? path.resolve(process.argv[2]) : fs.mkdtempSync(path.join(os.tmpdir(), 'codex-ts-'));
const version = execFileSync(codex, ['--version'], { encoding: 'utf8' }).trim();
fs.rmSync(out, { recursive: true, force: true });
execFileSync(codex, ['app-server', 'generate-ts', '--out', out], { stdio: 'inherit' });
fs.writeFileSync(path.join(out, 'VERSION'), `${version}\n`);
console.log(`generated Codex protocol snapshot (${version}) -> ${out}`);
