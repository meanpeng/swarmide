#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
import readline from 'node:readline';

interface SocketReply {
  id: number | string;
  ok: boolean;
  result?: unknown;
  error?: { code: number; message: string };
}

/** The seat token is read from a 0600 file (`--token-file`) so it never appears in this process's argv. */
function parseArgs(argv: string[]): { socket: string; seat: string; token: string } {
  let socket = '',
    seat = '',
    tokenFile = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--socket' && argv[i + 1]) socket = argv[++i]!;
    else if (argv[i] === '--seat' && argv[i + 1]) seat = argv[++i]!;
    else if (argv[i] === '--token-file' && argv[i + 1]) tokenFile = argv[++i]!;
  }
  let token = '';
  if (tokenFile) {
    try {
      token = fs.readFileSync(tokenFile, 'utf8').trim();
    } catch {
      process.stderr.write('swarm shim: seat token file is unreadable (seat revoked or kernel restarted)\n');
      process.exit(2);
    }
  }
  if (!socket || !seat || !token) {
    process.stderr.write('usage: shim --socket <path> --seat <seatId> --token-file <path>\n');
    process.exit(2);
  }
  return { socket, seat, token };
}

function callKernel(socketPath: string, payload: Record<string, unknown>): Promise<SocketReply> {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socketPath);
    conn.setEncoding('utf8');
    let buf = '',
      settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      conn.destroy();
      fn();
    };
    conn.on('connect', () => conn.write(JSON.stringify(payload) + '\n'));
    conn.on('data', (chunk: string) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx >= 0)
        done(() => {
          try {
            resolve(JSON.parse(buf.slice(0, idx).trim()) as SocketReply);
          } catch (err) {
            reject(err);
          }
        });
    });
    conn.on('error', (err) => done(() => reject(err)));
    conn.on('end', () => done(() => reject(new Error('kernel socket closed before response'))));
  });
}

const send = (msg: Record<string, unknown>) => process.stdout.write(JSON.stringify(msg) + '\n');

async function main(): Promise<void> {
  const cfg = parseArgs(process.argv.slice(2));
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let nextSockId = 1;
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    let msg: { id?: number | string; method?: string; params?: Record<string, unknown> };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    const { id, method = '' } = msg;
    if (id === undefined) continue;
    if (method === 'initialize') {
      const protocolVersion = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2025-11-25';
      send({
        jsonrpc: '2.0',
        id,
        result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'swarm-mcp', version: '0.1.0' } },
      });
      continue;
    }
    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      continue;
    }
    if (method === 'tools/list') {
      try {
        const reply = await callKernel(cfg.socket, { id: nextSockId++, seatId: cfg.seat, token: cfg.token, op: 'list_tools' });
        send(
          reply.ok
            ? { jsonrpc: '2.0', id, result: reply.result }
            : { jsonrpc: '2.0', id, error: reply.error ?? { code: -32000, message: 'list_tools failed' } },
        );
      } catch (err) {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } });
      }
      continue;
    }
    if (method === 'tools/call') {
      const name = typeof msg.params?.name === 'string' ? msg.params.name : '';
      const args =
        msg.params?.arguments && typeof msg.params.arguments === 'object' ? (msg.params.arguments as Record<string, unknown>) : {};
      try {
        const reply = await callKernel(cfg.socket, {
          id: nextSockId++,
          seatId: cfg.seat,
          token: cfg.token,
          op: 'call_tool',
          name,
          arguments: args,
        });
        const text = !reply.ok
          ? JSON.stringify({ error: reply.error?.message ?? 'tool call failed', code: reply.error?.code ?? -32000 })
          : typeof reply.result === 'string'
            ? reply.result
            : JSON.stringify(reply.result ?? { ok: true });
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: !reply.ok } });
      } catch (err) {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } });
      }
      continue;
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

void main();
