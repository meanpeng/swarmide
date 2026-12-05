import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServerSpec, SeatId, SeatRole, TaskId } from '@swarmide/shared';
import { resolveNodeBin } from '../adapters/bins';
import { newToken } from '../util/ids';
import { isKnownTool, isToolAllowedForRole, toolsForRole } from './tools';

export interface McpCallerContext { taskId: TaskId; seatId: SeatId; role: SeatRole; }
export interface SeatTokenGrant extends McpCallerContext { token: string; issuedAt: number; }
export type McpToolHandler = (ctx: McpCallerContext, toolName: string, args: Record<string, unknown>) => Promise<unknown>;
export interface SocketRequest { id: number | string; seatId: string; token: string; op: 'list_tools' | 'call_tool'; name?: string; arguments?: Record<string, unknown>; }
export interface SocketResponse { id: number | string; ok: boolean; result?: unknown; error?: { code: number; message: string }; }

function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8'), bb = Buffer.from(b, 'utf8');
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export const defaultShimPath = (): string => path.join(path.dirname(fileURLToPath(import.meta.url)), 'shim.js');

export class SwarmMcpServer {
  private server: net.Server | null = null;
  private socketDir: string | null = null;
  private socketPathValue: string | null = null;
  private readonly connections = new Set<net.Socket>();
  private readonly grantsBySeat = new Map<SeatId, SeatTokenGrant>();

  constructor(private readonly handler: McpToolHandler, private readonly opts: { socketPath?: string; shimPath?: string; nodeBin?: string } = {}) {}

  get socketPath(): string {
    if (!this.socketPathValue) throw new Error('SwarmMcpServer is not started');
    return this.socketPathValue;
  }

  async start(): Promise<string> {
    if (this.server && this.socketPathValue) return this.socketPathValue;
    let sockPath: string;
    if (this.opts.socketPath) {
      sockPath = this.opts.socketPath;
      fs.mkdirSync(path.dirname(sockPath), { recursive: true, mode: 0o700 });
      try { fs.unlinkSync(sockPath); } catch { /* ignore */ }
    } else {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swm-'));
      fs.chmodSync(dir, 0o700);
      this.socketDir = dir;
      sockPath = path.join(dir, 'mcp.sock');
    }
    const srv = net.createServer((sock) => this.handleConnection(sock));
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(sockPath, () => { srv.removeListener('error', reject); resolve(); });
    });
    fs.chmodSync(sockPath, 0o600);
    this.server = srv;
    this.socketPathValue = sockPath;
    return sockPath;
  }

  async close(): Promise<void> {
    for (const c of this.connections) { try { c.destroy(); } catch { /* ignore */ } }
    this.connections.clear();
    if (this.server) { await new Promise<void>((resolve) => this.server!.close(() => resolve())); this.server = null; }
    if (this.socketPathValue) { try { fs.unlinkSync(this.socketPathValue); } catch { /* ignore */ } this.socketPathValue = null; }
    if (this.socketDir) { try { fs.rmSync(this.socketDir, { recursive: true, force: true }); } catch { /* ignore */ } this.socketDir = null; }
    this.grantsBySeat.clear();
  }

  issueToken(taskId: TaskId, seatId: SeatId, role: SeatRole): SeatTokenGrant {
    const grant: SeatTokenGrant = { taskId, seatId, role, token: newToken(), issuedAt: Date.now() };
    this.grantsBySeat.set(seatId, grant);
    return grant;
  }

  revokeSeat(seatId: SeatId): void { this.grantsBySeat.delete(seatId); }
  revokeTask(taskId: TaskId): void { for (const [sid, g] of this.grantsBySeat) if (g.taskId === taskId) this.grantsBySeat.delete(sid); }

  buildServerSpec(taskId: TaskId, seatId: SeatId, role: SeatRole, env: Record<string, string> = {}): McpServerSpec {
    const grant = this.issueToken(taskId, seatId, role);
    return { name: 'swarm', command: this.opts.nodeBin ?? resolveNodeBin(), args: [this.opts.shimPath ?? defaultShimPath(), '--socket', this.socketPath, '--seat', grant.seatId, '--token', grant.token], env };
  }

  authenticate(seatId: string, token: string): SeatTokenGrant | null {
    if (!seatId || !token) return null;
    const grant = this.grantsBySeat.get(seatId as SeatId);
    return grant && timingSafeEqualStr(grant.token, token) ? grant : null;
  }

  async handleRequest(req: SocketRequest): Promise<SocketResponse> {
    const id = req?.id ?? 0;
    const fail = (code: number, message: string): SocketResponse => ({ id, ok: false, error: { code, message } });
    if (!req || typeof req !== 'object') return fail(-32600, 'invalid request');
    const grant = this.authenticate(String(req.seatId ?? ''), String(req.token ?? ''));
    if (!grant) return fail(-32001, 'unauthorized: invalid or revoked seat token');
    if (req.op === 'list_tools') return { id, ok: true, result: { tools: toolsForRole(grant.role) } };
    if (req.op !== 'call_tool') return fail(-32601, `unknown op: ${String((req as { op?: unknown }).op)}`);
    const name = typeof req.name === 'string' ? req.name : '';
    if (!isKnownTool(name)) return fail(-32601, `unknown tool: ${name}`);
    if (!isToolAllowedForRole(name, grant.role)) return fail(-32003, `forbidden: role '${grant.role}' is not permitted to call '${name}'`);
    const rawArgs = req.arguments && typeof req.arguments === 'object' && !Array.isArray(req.arguments) ? req.arguments : {};
    if ('taskId' in rawArgs && rawArgs.taskId !== undefined && rawArgs.taskId !== grant.taskId) return fail(-32003, 'forbidden: cross-task access denied');
    if ('callerSeatId' in rawArgs && rawArgs.callerSeatId !== undefined && rawArgs.callerSeatId !== grant.seatId) return fail(-32003, 'forbidden: seat impersonation denied');
    try { return { id, ok: true, result: await this.handler({ taskId: grant.taskId, seatId: grant.seatId, role: grant.role }, name, rawArgs) }; }
    catch (err) { return fail(-32000, err instanceof Error ? err.message : String(err)); }
  }

  private handleConnection(sock: net.Socket): void {
    this.connections.add(sock);
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', (chunk: string) => {
      buf += chunk;
      for (let idx = buf.indexOf('\n'); idx >= 0; idx = buf.indexOf('\n')) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) void this.processLine(sock, line);
      }
    });
    sock.on('close', () => this.connections.delete(sock));
    sock.on('error', () => this.connections.delete(sock));
  }

  private async processLine(sock: net.Socket, line: string): Promise<void> {
    let req: SocketRequest;
    try { req = JSON.parse(line) as SocketRequest; } catch {
      if (!sock.destroyed) sock.write(JSON.stringify({ id: 0, ok: false, error: { code: -32700, message: 'parse error' } }) + '\n');
      return;
    }
    const resp = await this.handleRequest(req);
    if (!sock.destroyed) sock.write(JSON.stringify(resp) + '\n');
  }
}
