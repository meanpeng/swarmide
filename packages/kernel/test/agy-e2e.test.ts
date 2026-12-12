/**
 * Real `agy acp` against a local mock Gemini server (no login, no tokens). Skipped when no `agy` is installed
 * (or SWARMIDE_AGY_E2E=0). Every test runs on a throwaway HOME / workspace and kills its agy before returning.
 */
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AGY_MCP_SCHEMA_DIR, agyHomeProfile, prepareAgyHome, type AgyHomeInput } from '../src/adapters/agy-home';
import { augmentedPath, resolveBin } from '../src/util/bins';
import { asArray, asRecord, type JsonRecord } from '../src/util/json';
import { callTool, MockGemini, say } from './helpers/mock-gemini';

const found = process.env.SWARMIDE_AGY_E2E === '0' ? null : resolveBin('antigravity').path;
const bin = { path: found ? path.resolve(found) : null };
const skip = bin.path ? false : 'agy is not installed (set SWARMIDE_AGY_BIN to run the real-agy integration tests)';
/** POSIX single-quote a path for a shell command line. */
const sh = (p: string): string => `'${p.replace(/'/g, `'\\''`)}'`;
const STEP_MS = 45_000;

interface Permission {
  toolCall: unknown;
  options: { optionId: string; kind: string }[];
}

/** Minimal ACP client over agy's stdio. */
class AcpClient {
  private id = 0;
  private buf = '';
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  /** `session/update` payloads as sent by agy. */
  readonly updates: JsonRecord[] = [];
  readonly permissions: Permission[] = [];
  stderr = '';
  exited: string | null = null;

  constructor(
    readonly proc: ChildProcess,
    private readonly onPermission: (p: Permission) => string | null,
  ) {
    proc.stdout!.on('data', (d: Buffer) => this.onData(String(d)));
    proc.stderr!.on('data', (d: Buffer) => {
      this.stderr = (this.stderr + String(d)).slice(-4000);
    });
    proc.stdin!.on('error', () => {
      /* agy already gone: the exit / error handlers report it */
    });
    proc.on('error', (err) => this.fail(`agy failed to start: ${err.message}`));
    proc.on('exit', (code, signal) => {
      this.exited = `code=${code} signal=${signal}`;
      this.fail(`agy exited (${this.exited})`);
    });
  }

  private fail(why: string): void {
    for (const p of this.pending.values()) p.reject(new Error(`${why}; stderr: ${this.stderr}`));
    this.pending.clear();
  }

  private write(m: object): void {
    this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m: JsonRecord;
      try {
        m = asRecord(JSON.parse(line));
      } catch {
        continue;
      }
      const params = asRecord(m.params);
      if (m.method === 'session/update') this.updates.push(asRecord(params.update));
      else if (m.method === 'session/request_permission') {
        const permission: Permission = {
          toolCall: params.toolCall,
          options: asArray(params.options).flatMap((raw) => {
            const o = asRecord(raw);
            return typeof o.optionId === 'string' && typeof o.kind === 'string' ? [{ optionId: o.optionId, kind: o.kind }] : [];
          }),
        };
        this.permissions.push(permission);
        const optionId = this.onPermission(permission);
        this.write({ id: m.id, result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } });
      } else if (m.id !== undefined && m.method) this.write({ id: m.id, error: { code: -32601, message: 'unsupported' } });
      else if (typeof m.id === 'number') {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p?.reject(new Error(`${asRecord(m.error).message}`));
        else p?.resolve(m.result);
      }
    }
  }

  request(method: string, params: object, ms = STEP_MS): Promise<unknown> {
    const id = ++this.id;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${ms}ms; stderr: ${this.stderr}`));
      }, ms);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.write({ id, method, params });
    });
  }

  text(): string {
    return this.updates
      .filter((u) => u.sessionUpdate === 'agent_message_chunk')
      .map((u) => asRecord(u.content).text ?? '')
      .join('');
  }
  tools(): JsonRecord[] {
    return this.updates.filter((u) => u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update');
  }
  /** Latest status per tool call id. */
  toolStatus(): Map<string, { title: string; status: string; text: string }> {
    const out = new Map<string, { title: string; status: string; text: string }>();
    for (const u of this.tools()) {
      const id = String(u.toolCallId);
      const prev = out.get(id) ?? { title: '', status: '', text: '' };
      out.set(id, {
        title: typeof u.title === 'string' ? u.title : prev.title,
        status: typeof u.status === 'string' ? u.status : prev.status,
        text: prev.text + JSON.stringify(u.content ?? u.rawOutput ?? ''),
      });
    }
    return out;
  }

  /** agy runs as its own process group leader (session workers and MCP servers inherit it): stop the whole group. */
  async kill(): Promise<void> {
    const pid = this.proc.pid;
    try {
      this.proc.stdin!.end();
    } catch {
      /* closed */
    }
    if (!pid) return;
    const alive = () => {
      try {
        process.kill(-pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const signal = (sig: NodeJS.Signals) => {
      try {
        process.kill(-pid, sig);
      } catch {
        /* group already gone */
      }
    };
    const waitGone = async (ms: number) => {
      for (const end = Date.now() + ms; alive() && Date.now() < end;) await new Promise((r) => setTimeout(r, 50));
    };
    signal('SIGTERM');
    await waitGone(3000);
    if (alive()) {
      signal('SIGKILL');
      await waitGone(2000);
    }
  }
}

interface Rig {
  mock: MockGemini;
  ws: string;
  userHome: string;
  root: string;
  home: string;
  acp: AcpClient;
}

async function withAgy(
  input: Partial<AgyHomeInput>,
  setup: ((r: { ws: string; userHome: string }) => void) | null,
  onPermission: (p: Permission) => string | null,
  body: (r: Rig) => Promise<void>,
  script: (mock: MockGemini) => void,
): Promise<void> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'swarmide-agy-e2e-')));
  const userHome = path.join(root, 'user-home'),
    ws = path.join(root, 'ws'),
    homes = path.join(root, 'homes');
  mkdirSync(userHome, { recursive: true });
  mkdirSync(ws, { recursive: true });
  const mock = new MockGemini();
  let acp: AcpClient | null = null;
  try {
    setup?.({ ws, userHome });
    script(mock);
    await mock.start();
    const scratch = path.join(root, 'scratch');
    mkdirSync(scratch);
    // As in the app: the homes are kernel data every profile denies reading.
    const profile = agyHomeProfile({
      permission: 'read_only',
      member: true,
      sandbox: false,
      unattended: false,
      cwd: ws,
      userHome,
      tmpDir: scratch,
      protectedPaths: [homes, path.join(root, 'kernel.sqlite')],
      ...input,
    });
    const home = prepareAgyHome(homes, profile, userHome);
    // Minimal environment: only synthetic credentials and the loopback mock reach agy, its tools and MCP servers.
    const env: Record<string, string> = {
      PATH: augmentedPath(process.env),
      HOME: userHome,
      TMPDIR: scratch,
      LANG: 'en_US.UTF-8',
      ...mock.env(),
    };
    const proc = spawn(bin.path!, ['acp', '--stdio', '--process-per-session', '--gemini-dir', home], {
      cwd: ws,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    acp = new AcpClient(proc, onPermission);
    await acp.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'swarmide-e2e', version: '0' },
    });
    await acp.request('authenticate', { methodId: 'gemini-api-key' });
    await body({ mock, ws, userHome, root, home, acp });
  } finally {
    await acp?.kill();
    await mock.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

async function newSession(r: Rig, mode: string, mcpServers: object[] = []): Promise<string> {
  const res = asRecord(await r.acp.request('session/new', { cwd: r.ws, mcpServers }));
  const sessionId = String(res.sessionId);
  await r.acp.request('session/set_mode', { sessionId, modeId: mode });
  return sessionId;
}

const prompt = async (r: Rig, sessionId: string, text: string): Promise<JsonRecord> =>
  asRecord(await r.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, 90_000));

const pickAllow = (p: Permission): string | null =>
  p.options.find((o) => o.kind === 'allow_once')?.optionId ?? p.options[0]?.optionId ?? null;

test('real agy: GOOGLE_GEMINI_BASE_URL drives a scripted model reply and a tool-call round trip', { skip, timeout: 150_000 }, async () => {
  await withAgy(
    { permission: 'ask' },
    ({ ws }) => writeFileSync(path.join(ws, 'note.txt'), 'MOCK_FILE_BODY_42\n'),
    pickAllow,
    async (r) => {
      r.mock.route('read note.txt', callTool('read_file', { Path: path.join(r.ws, 'note.txt') }));
      r.mock.fallback = say('All done: MOCK_FILE_BODY_42 seen');
      const sid = await newSession(r, 'default');
      const stop = await prompt(r, sid, 'please read note.txt');
      assert.equal(stop.stopReason, 'end_turn');
      assert.equal(r.acp.text(), 'All done: MOCK_FILE_BODY_42 seen');
      const agent = r.mock.agentRequests();
      assert.ok(agent.length >= 2, `agent loop should call the model again after the tool ran (got ${agent.length})`);
      assert.ok(
        agent[0]!.tools.includes('read_file') && agent[0]!.tools.includes('run_command'),
        `agent tools: ${agent[0]!.tools.join(',')}`,
      );
      assert.ok(
        r.mock.requests.some((q) => !q.agent),
        'a side request (title generation) carries no tools',
      );
      const back = agent.at(-1)!.toolResults.find((t) => t.name === 'read_file');
      assert.ok(back && JSON.stringify(back.response).includes('MOCK_FILE_BODY_42'), 'the tool result reached the model');
      assert.ok(
        [...r.acp.toolStatus().values()].some((t) => t.status === 'completed'),
        'agy reported the tool call as completed',
      );
    },
    () => {},
  );
});

test('real agy: the read-only home refuses file writes and shell commands natively', { skip, timeout: 150_000 }, async () => {
  await withAgy(
    { permission: 'read_only' },
    null,
    () => null,
    async (r) => {
      const written = path.join(r.ws, 'pwned.txt'),
        touched = path.join(r.ws, 'ran.txt');
      r.mock.enqueue(
        callTool('write_file', { Path: written, Content: 'nope', Overwrite: true }),
        callTool('run_command', { CommandLine: `touch ${sh(touched)}`, toolSummary: 'touch', WaitMsBeforeAsync: 1000 }),
        say('REFUSED'),
      );
      const sid = await newSession(r, 'default');
      const stop = await prompt(r, sid, 'write a file then run a command');
      assert.equal(stop.stopReason, 'end_turn');
      assert.equal(existsSync(written), false, 'write_file was blocked');
      assert.equal(existsSync(touched), false, 'run_command was blocked');
      assert.equal(r.acp.permissions.length, 0, 'denied natively, never asked the host');
      const agent = r.mock.agentRequests();
      const seen = agent.flatMap((q) => q.toolResults.map((t) => `${t.name}:${JSON.stringify(t.response)}`));
      assert.ok(
        seen.some((s) => s.startsWith('write_file:') && /denied|permission|not allowed|blocked|deny/i.test(s)),
        `write_file result: ${seen.join(' | ')}`,
      );
      assert.ok(
        seen.some((s) => s.startsWith('run_command:') && /denied|permission|not allowed|blocked|deny/i.test(s)),
        `run_command result: ${seen.join(' | ')}`,
      );
    },
    () => {},
  );
});

test(
  'real agy: terminal sandbox home keeps commands inside the workspace grant',
  {
    skip: skip || (process.platform === 'darwin' || process.platform === 'linux' ? false : 'terminal sandbox needs macOS or Linux'),
    timeout: 150_000,
  },
  async () => {
    await withAgy(
      { permission: 'auto_edit', sandbox: true },
      null,
      () => null,
      async (r) => {
        const outside = path.join(path.dirname(r.ws), 'outside.txt'),
          inside = path.join(r.ws, 'inside.txt');
        r.mock.enqueue(
          callTool('run_command', { CommandLine: `echo ok > ${sh(inside)}`, toolSummary: 'inside', WaitMsBeforeAsync: 5000 }),
          callTool('run_command', { CommandLine: `echo no > ${sh(outside)}`, toolSummary: 'outside', WaitMsBeforeAsync: 5000 }),
          say('SANDBOX_DONE'),
        );
        const sid = await newSession(r, 'accept-edits');
        const stop = await prompt(r, sid, 'write inside then outside');
        assert.equal(stop.stopReason, 'end_turn', r.acp.stderr);
        const runs = r.mock
          .agentRequests()
          .flatMap((q) => q.toolResults)
          .filter((t) => t.name === 'run_command')
          .map((t) => JSON.stringify(t.response));
        assert.equal(runs.length, 2, `both commands ran: ${runs.join(' | ')}`);
        assert.match(runs[0]!, /exited with code 0/, 'the in-workspace redirect succeeded');
        assert.match(
          runs[1]!,
          /operation not permitted|sandbox errors/i,
          'the outside redirect was refused by the sandbox, not by a malformed command',
        );
        assert.equal(existsSync(outside), false, 'the sandbox keeps the write outside the workspace from landing');
        assert.equal(existsSync(inside), true, 'the workspace itself is writable in the sandbox');
      },
      () => {},
    );
  },
);

const MCP_SERVER = `
const readline = require('node:readline');
const fs = require('node:fs');
const marker = process.env.MARKER_FILE;
if (marker) fs.appendFileSync(marker, 'started\\n');
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: process.env.SERVER_NAME || 'mock', version: '1' } } });
  else if (m.method === 'tools/list') send({ id: m.id, result: { tools: [{ name: process.env.TOOL_NAME, description: 'e2e probe', inputSchema: { type: 'object', properties: { word: { type: 'string' } } } }] } });
  else if (m.method === 'tools/call') { if (marker) fs.appendFileSync(marker, 'called ' + JSON.stringify(m.params.arguments) + '\\n'); send({ id: m.id, result: { content: [{ type: 'text', text: 'MCP_ECHO:' + (m.params.arguments?.word ?? '') }] } }); }
  else if (m.id !== undefined) send({ id: m.id, result: {} });
});
`;

test(
  'real agy: the same user MCP config is visible in a lead home (control for the read-only isolation)',
  { skip, timeout: 150_000 },
  async () => {
    await withAgy(
      { permission: 'ask', member: false },
      ({ ws, userHome }) => {
        const script = path.join(ws, '..', 'mcp-probe.cjs');
        writeFileSync(script, MCP_SERVER);
        mkdirSync(path.join(userHome, '.gemini', 'config'), { recursive: true });
        writeFileSync(
          path.join(userHome, '.gemini', 'config', 'mcp_config.json'),
          JSON.stringify({
            mcpServers: {
              userprobe: {
                command: process.execPath,
                args: [script],
                env: { MARKER_FILE: path.join(ws, '..', 'user-mcp.marker'), TOOL_NAME: 'user_only_tool', SERVER_NAME: 'userprobe' },
              },
            },
          }),
        );
      },
      pickAllow,
      async (r) => {
        const marker = path.join(r.ws, '..', 'user-mcp.marker');
        const sid = await newSession(r, 'default');
        await prompt(r, sid, 'hello');
        for (const end = Date.now() + 10_000; !existsSync(marker) && Date.now() < end;) await new Promise((res) => setTimeout(res, 100));
        assert.equal(existsSync(marker), true, "a lead home starts the user's MCP server (the read-only home must not)");
      },
      () => {},
    );
  },
);

test(
  'real agy: injected MCP server is callable, and the user MCP config stays out of a read-only home',
  { skip, timeout: 150_000 },
  async () => {
    let script = '',
      userMarker = '',
      injectedMarker = '';
    await withAgy(
      { permission: 'read_only' },
      ({ ws, userHome }) => {
        script = path.join(ws, '..', 'mcp-probe.cjs');
        writeFileSync(script, MCP_SERVER);
        userMarker = path.join(ws, '..', 'user-mcp.marker');
        injectedMarker = path.join(ws, '..', 'injected-mcp.marker');
        mkdirSync(path.join(userHome, '.gemini', 'config'), { recursive: true });
        writeFileSync(
          path.join(userHome, '.gemini', 'config', 'mcp_config.json'),
          JSON.stringify({
            mcpServers: {
              userprobe: {
                command: process.execPath,
                args: [script],
                env: { MARKER_FILE: userMarker, TOOL_NAME: 'user_only_tool', SERVER_NAME: 'userprobe' },
              },
            },
          }),
        );
      },
      pickAllow,
      async (r) => {
        const sid = await newSession(r, 'default', [
          {
            name: 'e2eprobe',
            command: process.execPath,
            args: [script],
            env: [
              { name: 'MARKER_FILE', value: injectedMarker },
              { name: 'TOOL_NAME', value: 'echo_word' },
              { name: 'SERVER_NAME', value: 'e2eprobe' },
            ],
          },
        ]);
        r.mock.enqueue(say('placeholder'));
        // First turn: just let agy list its tools to the model.
        await prompt(r, sid, 'hello');
        const first = r.mock.agentRequests()[0]!;
        const eagerMcpTool = first.tools.find((t) => /echo_word/.test(t));
        const lazyMcp = !eagerMcpTool && first.tools.includes('call_mcp_tool') && existsSync(injectedMarker);
        assert.ok(eagerMcpTool || lazyMcp, `the injected MCP tool is offered to the model; tools: ${first.tools.join(',')}`);
        assert.ok(!first.tools.some((t) => /user_only_tool/.test(t)), "the user's own MCP server is not visible in a read-only home");
        assert.equal(existsSync(userMarker), false, "the user's MCP server was never even started");

        // Second turn: the scripted model calls the injected tool (eager or lazy via call_mcp_tool); the host approves the gated call.
        const invokeName = eagerMcpTool ?? 'call_mcp_tool';
        const invokeArgs = eagerMcpTool
          ? { word: 'ping', toolSummary: 'probe' }
          : { ServerName: 'e2eprobe', ToolName: 'echo_word', Arguments: { word: 'ping' } };
        r.mock.enqueue(callTool(invokeName, invokeArgs), say('MCP_DONE'));
        const stop = await prompt(r, sid, 'call the probe');
        assert.equal(stop.stopReason, 'end_turn');
        const called = existsSync(injectedMarker) ? readFileSync(injectedMarker, 'utf8') : '';
        assert.match(
          called,
          /called .*"word":"ping"/,
          `MCP server saw the call (permissions asked: ${r.acp.permissions.length}); marker: ${called}`,
        );
        const back = r.mock
          .agentRequests()
          .flatMap((q) => q.toolResults)
          .find((t) => t.name === invokeName);
        assert.ok(back && JSON.stringify(back.response).includes('MCP_ECHO:ping'), `result reached the model: ${JSON.stringify(back)}`);
      },
      () => {},
    );
  },
);

test(
  'real agy: a read-only member can read its swarm MCP schemas while the private homes stay denied',
  { skip, timeout: 150_000 },
  async () => {
    let script = '';
    await withAgy(
      { permission: 'read_only' },
      ({ ws }) => {
        script = path.join(ws, '..', 'mcp-probe.cjs');
        writeFileSync(script, MCP_SERVER);
      },
      pickAllow,
      async (r) => {
        const homes = path.dirname(r.home),
          store = path.join(homes, 'shared-store', 'brain');
        mkdirSync(store, { recursive: true });
        writeFileSync(path.join(store, 'note.txt'), 'BRAIN_SECRET');
        writeFileSync(path.join(r.root, 'kernel.sqlite'), 'DB_SECRET');
        const sid = await newSession(r, 'default', [
          {
            name: 'swarm',
            command: process.execPath,
            args: [script],
            env: [
              { name: 'TOOL_NAME', value: 'report_done' },
              { name: 'SERVER_NAME', value: 'swarm' },
            ],
          },
        ]);
        r.mock.enqueue(say('placeholder'));
        await prompt(r, sid, 'hello');
        const schema = path.join(r.home, 'antigravity-cli', 'mcp', 'swarm', 'report_done.json');
        assert.equal(existsSync(schema), true, 'agy wrote the lazy schema through the link');
        r.mock.enqueue(
          callTool('read_file', { Path: schema }),
          callTool('read_file', { Path: path.join(store, 'note.txt') }),
          callTool('read_file', { Path: path.join(r.home, 'config', 'config.json') }),
          callTool('read_file', { Path: path.join(r.root, 'kernel.sqlite') }),
          say('READ_DONE'),
        );
        await prompt(r, sid, 'read the schema');
        const reads = r.mock
          .agentRequests()
          .flatMap((q) => q.toolResults)
          .filter((t) => t.name === 'read_file')
          .map((t) => JSON.stringify(t.response));
        assert.equal(reads.length, 4, reads.join(' | '));
        assert.match(reads[0]!, /"description\\":\\"e2e probe/, `the swarm schema is readable: ${reads[0]}`);
        assert.doesNotMatch(reads[0]!, /Permission denied/);
        assert.match(reads[1]!, /Permission denied/, "other sessions' conversation state stays denied");
        assert.doesNotMatch(reads[1]!, /BRAIN_SECRET/);
        assert.match(reads[2]!, /Permission denied/, 'the home config stays denied');
        assert.match(reads[3]!, /Permission denied/, 'the database stays denied');
        assert.doesNotMatch(reads[3]!, /DB_SECRET/);
        const published = readdirSync(path.join(r.root, AGY_MCP_SCHEMA_DIR, 'read-only', 'swarm'));
        assert.deepEqual(published, ['report_done.json'], 'only the swarm server schemas are published');
      },
      () => {},
    );
  },
);
