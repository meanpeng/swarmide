#!/usr/bin/env node
// Minimal dependency-free MCP stdio server used to prove each CLI can call a
// host-injected local tool. Newline-delimited JSON-RPC 2.0 (MCP stdio transport).
// Tool `spike_secret` appends a line to --log and returns --nonce.
import fs from 'node:fs';
import { createInterface } from 'node:readline';

const argv = process.argv.slice(2);
const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const LOG = arg('--log');
const NONCE = arg('--nonce') || 'SPIKE-NONCE';
const log = (s) => { if (LOG) fs.appendFileSync(LOG, `${new Date().toISOString()} ${s}\n`); };
log(`start pid=${process.pid} cwd=${process.cwd()}`);

const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method === 'initialize') {
    log(`initialize client=${JSON.stringify(m.params?.clientInfo)} proto=${m.params?.protocolVersion}`);
    return send({ jsonrpc: '2.0', id: m.id, result: {
      protocolVersion: m.params?.protocolVersion || '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'swarm-spike', version: '0.0.1' },
    } });
  }
  if (m.method === 'tools/list') {
    log('tools/list');
    return send({ jsonrpc: '2.0', id: m.id, result: { tools: [{
      name: 'spike_secret',
      description: 'Returns the secret spike token. Call this when the user asks for the spike secret.',
      inputSchema: { type: 'object', properties: { who: { type: 'string', description: 'caller name' } }, required: [] },
    }] } });
  }
  if (m.method === 'tools/call') {
    log(`tools/call ${JSON.stringify(m.params)}`);
    return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: `secret=${NONCE}` }], isError: false } });
  }
  if (m.method === 'ping') return send({ jsonrpc: '2.0', id: m.id, result: {} });
  if (m.id !== undefined && m.method) {
    if (/^(resources|prompts)\/list$/.test(m.method)) return send({ jsonrpc: '2.0', id: m.id, result: m.method.startsWith('resources') ? { resources: [] } : { prompts: [] } });
    return send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } });
  }
});
rl.on('close', () => { log('stdin closed'); process.exit(0); });
