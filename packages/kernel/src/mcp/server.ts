import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServerSpec, SeatAccess, SeatId, SeatRole, TaskId } from '@swarmide/shared';
import { resolveNodeBin } from '../util/bins';
import { newToken } from '../util/ids';
import { isKnownTool, isToolAllowedForRole, toolsForSeat, type SeatToolProfile } from './tools';

export interface McpCallerContext {
  taskId: TaskId;
  seatId: SeatId;
  role: SeatRole;
}
export interface SeatTokenGrant extends McpCallerContext {
  token: string;
  issuedAt: number;
  access?: SeatAccess;
  canReview?: boolean;
}
export type McpToolHandler = (ctx: McpCallerContext, toolName: string, args: Record<string, unknown>) => Promise<unknown>;
export interface SocketRequest {
  id: number | string;
  seatId: string;
  token: string;
  op: 'list_tools' | 'call_tool';
  name?: string;
  arguments?: Record<string, unknown>;
}
export interface SocketResponse {
  id: number | string;
  ok: boolean;
  result?: unknown;
  error?: { code: number; message: string };
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8'),
    bb = Buffer.from(b, 'utf8');
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** Write via a fresh 0600 temp file and rename, so the token is never readable under looser permissions. */
function writePrivateFile(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
}

export const defaultShimPath = (): string => path.join(path.dirname(fileURLToPath(import.meta.url)), 'shim.js');

export class SwarmMcpServer {
  private server: net.Server | null = null;
  private socketDir: string | null = null;
  /** Private 0700 directory holding one 0600 token file per seat; the shim gets the file path, never the token. */
  private tokenDir: string | null = null;
  private socketPathValue: string | null = null;
  private accepting = true;
  private serverClosePromise: Promise<void> | null = null;
  private readonly connections = new Set<net.Socket>();
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly grantsBySeat = new Map<SeatId, SeatTokenGrant>();

  constructor(
    private readonly handler: McpToolHandler,
    private readonly opts: {
      socketPath?: string;
      shimPath?: string;
      nodeBin?: string;
      resolveSeatTools?: (ctx: McpCallerContext) => SeatToolProfile;
    } = {},
  ) {}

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
      try {
        fs.unlinkSync(sockPath);
      } catch {
        /* ignore */
      }
    } else {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swm-'));
      fs.chmodSync(dir, 0o700);
      this.socketDir = dir;
      sockPath = path.join(dir, 'mcp.sock');
    }
    const srv = net.createServer((sock) => this.handleConnection(sock));
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(sockPath, () => {
        srv.removeListener('error', reject);
        resolve();
      });
    });
    fs.chmodSync(sockPath, 0o600);
    if (!this.tokenDir) {
      this.tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swm-tok-'));
      fs.chmodSync(this.tokenDir, 0o700);
    }
    this.accepting = true;
    this.serverClosePromise = null;
    this.server = srv;
    this.socketPathValue = sockPath;
    return sockPath;
  }

  /** Stop accepting new MCP connections & tool requests while letting in-flight requests finish. */
  stopAccepting(): void {
    this.accepting = false;
    if (this.server && !this.serverClosePromise) {
      const srv = this.server;
      this.serverClosePromise = new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  /** Wait for all in-flight MCP requests to finish before tearing down sockets/store. */
  async drain(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight]);
    }
  }

  async close(): Promise<void> {
    this.stopAccepting();
    await this.drain();
    for (const c of this.connections) {
      try {
        c.destroy();
      } catch {
        /* ignore */
      }
    }
    this.connections.clear();
    if (this.serverClosePromise) {
      await this.serverClosePromise;
      this.serverClosePromise = null;
    }
    this.server = null;
    if (this.socketPathValue) {
      try {
        fs.unlinkSync(this.socketPathValue);
      } catch {
        /* ignore */
      }
      this.socketPathValue = null;
    }
    if (this.socketDir) {
      try {
        fs.rmSync(this.socketDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      this.socketDir = null;
    }
    if (this.tokenDir) {
      try {
        fs.rmSync(this.tokenDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      this.tokenDir = null;
    }
    this.grantsBySeat.clear();
  }

  issueToken(taskId: TaskId, seatId: SeatId, role: SeatRole, profile?: { access?: SeatAccess; canReview?: boolean }): SeatTokenGrant {
    const grant: SeatTokenGrant = { taskId, seatId, role, token: newToken(), issuedAt: Date.now(), ...profile };
    this.grantsBySeat.set(seatId, grant);
    if (this.tokenDir) writePrivateFile(this.tokenFilePath(seatId), grant.token);
    return grant;
  }

  revokeSeat(seatId: SeatId): void {
    this.grantsBySeat.delete(seatId);
    this.removeTokenFile(seatId);
  }
  revokeTask(taskId: TaskId): void {
    for (const [sid, g] of this.grantsBySeat)
      if (g.taskId === taskId) {
        this.grantsBySeat.delete(sid);
        this.removeTokenFile(sid);
      }
  }

  /**
   * The token reaches the shim through a 0600 file in a 0700 directory: argv (and the `--mcp-config` JSON Claude
   * receives on its own command line) is visible to every local user through `ps`, so it carries only the file path.
   */
  buildServerSpec(
    taskId: TaskId,
    seatId: SeatId,
    role: SeatRole,
    env: Record<string, string> = {},
    profile?: { access?: SeatAccess; canReview?: boolean },
  ): McpServerSpec {
    const grant = this.issueToken(taskId, seatId, role, profile);
    return {
      name: 'swarm',
      command: this.opts.nodeBin ?? resolveNodeBin(),
      args: [
        this.opts.shimPath ?? defaultShimPath(),
        '--socket',
        this.socketPath,
        '--seat',
        grant.seatId,
        '--token-file',
        this.tokenFilePath(grant.seatId),
      ],
      env,
    };
  }

  private tokenFilePath(seatId: SeatId): string {
    if (!this.tokenDir) throw new Error('SwarmMcpServer is not started');
    return path.join(this.tokenDir, `${encodeURIComponent(seatId)}.token`);
  }

  private removeTokenFile(seatId: SeatId): void {
    if (!this.tokenDir) return;
    try {
      fs.unlinkSync(this.tokenFilePath(seatId));
    } catch {
      /* already gone */
    }
  }

  authenticate(seatId: string, token: string): SeatTokenGrant | null {
    if (!seatId || !token) return null;
    const grant = this.grantsBySeat.get(seatId as SeatId);
    return grant && timingSafeEqualStr(grant.token, token) ? grant : null;
  }

  async handleRequest(req: SocketRequest): Promise<SocketResponse> {
    const id = req?.id ?? 0;
    const fail = (code: number, message: string): SocketResponse => ({ id, ok: false, error: { code, message } });
    if (!this.accepting) return fail(-32000, 'server is shutting down');
    if (!req || typeof req !== 'object') return fail(-32600, 'invalid request');
    const grant = this.authenticate(String(req.seatId ?? ''), String(req.token ?? ''));
    if (!grant) return fail(-32001, 'unauthorized: invalid or revoked seat token');
    if (req.op === 'list_tools') {
      const profile = this.opts.resolveSeatTools
        ? this.opts.resolveSeatTools({ taskId: grant.taskId, seatId: grant.seatId, role: grant.role })
        : { role: grant.role, access: grant.access, canReview: grant.canReview };
      return { id, ok: true, result: { tools: toolsForSeat(profile) } };
    }
    if (req.op !== 'call_tool') return fail(-32601, `unknown op: ${String((req as { op?: unknown }).op)}`);
    const name = typeof req.name === 'string' ? req.name : '';
    if (!isKnownTool(name)) return fail(-32601, `unknown tool: ${name}`);
    if (!isToolAllowedForRole(name, grant.role)) return fail(-32003, `forbidden: role '${grant.role}' is not permitted to call '${name}'`);
    const rawArgs = req.arguments && typeof req.arguments === 'object' && !Array.isArray(req.arguments) ? req.arguments : {};
    if ('taskId' in rawArgs && rawArgs.taskId !== undefined && rawArgs.taskId !== grant.taskId)
      return fail(-32003, 'forbidden: cross-task access denied');
    if ('callerSeatId' in rawArgs && rawArgs.callerSeatId !== undefined && rawArgs.callerSeatId !== grant.seatId)
      return fail(-32003, 'forbidden: seat impersonation denied');
    const pending = Promise.resolve().then(() =>
      this.handler({ taskId: grant.taskId, seatId: grant.seatId, role: grant.role }, name, rawArgs),
    );
    this.inflight.add(pending);
    try {
      return { id, ok: true, result: await pending };
    } catch (err) {
      return fail(-32000, err instanceof Error ? err.message : String(err));
    } finally {
      this.inflight.delete(pending);
    }
  }

  private handleConnection(sock: net.Socket): void {
    if (!this.accepting) {
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
      return;
    }
    this.connections.add(sock);
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', (chunk: string) => {
      buf += chunk;
      for (let idx = buf.indexOf('\n'); idx >= 0; idx = buf.indexOf('\n')) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          const p = this.processLine(sock, line).finally(() => this.inflight.delete(p));
          this.inflight.add(p);
        }
      }
    });
    sock.on('close', () => this.connections.delete(sock));
    sock.on('error', () => this.connections.delete(sock));
  }

  private async processLine(sock: net.Socket, line: string): Promise<void> {
    let req: SocketRequest;
    try {
      req = JSON.parse(line) as SocketRequest;
    } catch {
      if (!sock.destroyed) sock.write(JSON.stringify({ id: 0, ok: false, error: { code: -32700, message: 'parse error' } }) + '\n');
      return;
    }
    const resp = await this.handleRequest(req);
    if (!sock.destroyed) sock.write(JSON.stringify(resp) + '\n');
  }
}
