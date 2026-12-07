import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CONTRACT_VERSION, type RpcEventFrame, type RpcFrame, type RpcResponseFrame, type TaskId } from '@swarmide/shared';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// dist/packages/kernel/test -> dist/entry-stdio.js & dist/entry-electron.js
const DIST_ROOT = path.resolve(HERE, '../../..');
const ENTRY_STDIO = path.join(DIST_ROOT, 'entry-stdio.js');
const ENTRY_ELECTRON = path.join(DIST_ROOT, 'entry-electron.js');

class StdioRpcClient {
  private nextId = 1;
  private readonly pending = new Map<number, (res: RpcResponseFrame) => void>();
  readonly events: RpcEventFrame[] = [];
  readonly proc;

  constructor(env: Record<string, string>) {
    this.proc = spawn(process.execPath, [ENTRY_STDIO], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    const rl = readline.createInterface({ input: this.proc.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const frame = JSON.parse(line) as RpcFrame;
      if (frame.kind === 'res') {
        const resolve = this.pending.get(frame.id);
        this.pending.delete(frame.id);
        resolve?.(frame);
      } else if (frame.kind === 'evt') {
        this.events.push(frame);
      }
    });
  }

  call(method: string, params: unknown): Promise<RpcResponseFrame> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 10_000);
      this.pending.set(id, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      this.proc.stdin.write(JSON.stringify({ kind: 'req', id, method, params }) + '\n');
    });
  }

  async close(): Promise<void> {
    this.proc.stdin.end();
    await new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null) return resolve();
      this.proc.once('exit', () => resolve());
    });
  }
}

test('headless stdio NDJSON RPC E2E smoke test: contract check, task lifecycle, monotonic eventSeq, search & talent', async () => {
  assert.ok(fs.existsSync(ENTRY_STDIO), `missing flat entry ${ENTRY_STDIO}`);
  assert.ok(fs.existsSync(ENTRY_ELECTRON), `missing flat entry ${ENTRY_ELECTRON}`);

  // Verify zero `electron` imports anywhere in kernel source or dist!
  const entryElectronSrc = fs.readFileSync(path.join(DIST_ROOT, 'packages/kernel/src/entry-electron.js'), 'utf8');
  assert.ok(!/from\s+['"]electron['"]|require\(['"]electron['"]\)/.test(entryElectronSrc), 'kernel MUST NOT import electron');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-e2e-'));
  const rosterCopy = path.join(tmpDir, 'roster.md');
  fs.writeFileSync(
    rosterCopy,
    '# 人才库\n\n| 候选人 | 怎么招 | 推理档位 | 擅长 | 短板 |\n|---|---|---|---|---|\n| GPT-6.2 Astra | `codex-run -m gpt-6.2-astra` | high | 审查准 | 慢 |\n\n## 实测记录\n',
    'utf8',
  );

  const client = new StdioRpcClient({
    SWARMIDE_DATA_DIR: path.join(tmpDir, 'data'),
    SWARMIDE_WORKTREE_ROOT: path.join(tmpDir, 'worktrees'),
    SWARMIDE_ROSTER_PATH: rosterCopy,
    // Point CLI bins to nonexistent paths so probe() stays fast & never invokes real CLIs
    SWARMIDE_CLAUDE_BIN: '/nonexistent/claude',
    SWARMIDE_CODEX_BIN: '/nonexistent/codex',
    SWARMIDE_AGY_BIN: '/nonexistent/agy',
  });

  try {
    // 1. Contract version mismatch -> contract_mismatch error
    const badHello = await client.call('kernel/hello', { uiVersion: '0.1.0', contractVersion: '9.9.9' });
    assert.equal(badHello.ok, false);
    assert.equal(badHello.error.code, 'contract_mismatch');

    // 2. Valid kernel/hello -> 3 backend capability records
    const hello = await client.call('kernel/hello', { uiVersion: '0.1.0', contractVersion: CONTRACT_VERSION });
    assert.equal(hello.ok, true);
    const helloResult = hello.result as { contractVersion: string; backends: { backend: string }[] };
    assert.equal(helloResult.contractVersion, CONTRACT_VERSION);
    assert.equal(helloResult.backends.length, 3);

    // 3. Create task -> rename -> list -> get -> mentionCandidates (empty) -> previewRoute -> search -> talent -> archive
    const created = await client.call('task/create', {
      title: '端到端冒烟任务',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: 'high' },
      permission: 'ask',
    });
    assert.equal(created.ok, true);
    const taskId = (created.result as { task: { id: TaskId } }).task.id;

    const renamed = await client.call('task/rename', { taskId, title: '端到端冒烟任务（已重命名）' });
    assert.equal(renamed.ok, true);

    const list = await client.call('task/list', {});
    assert.equal(list.ok, true);
    assert.equal((list.result as unknown[]).length, 1);

    const cands = await client.call('composer/mentionCandidates', { taskId });
    assert.equal(cands.ok, true);
    assert.deepEqual(cands.result, []);

    const preview = await client.call('composer/previewRoute', { taskId, text: '你好主控', mentions: [], focusSeatId: null });
    assert.equal(preview.ok, true);
    assert.deepEqual(preview.result, { route: { mode: 'lead', mentions: [] }, rejections: [] });

    const hits = await client.call('search/query', { query: '端到端冒烟', limit: 10 });
    assert.equal(hits.ok, true);
    assert.ok((hits.result as { taskId: string }[]).some((h) => h.taskId === taskId));

    // v3 single-direction mirror: read-only talent/list never implicitly parses roster.md into SQLite
    const talent = await client.call('talent/list', {});
    assert.equal(talent.ok, true);
    assert.deepEqual(talent.result, []);

    const archived = await client.call('task/archive', { taskId });
    assert.equal(archived.ok, true);
    assert.equal((archived.result as { status: string }).status, 'archived');

    // 4. Verify strictly monotonic eventSeq (1, 2, 3...)
    assert.ok(client.events.length >= 4, `expected pushed events, got ${client.events.length}`);
    for (let i = 0; i < client.events.length; i++) {
      assert.equal(client.events[i]!.eventSeq, i + 1, 'eventSeq must be strictly monotonic starting at 1');
    }
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('entry-electron.js boots without Electron and serves RpcFrame over simulated utilityProcess parentPort/MessagePort', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-elec-e2e-'));
  // Run a tiny Node harness that attaches a mock `process.parentPort` (matching Electron utilityProcess)
  // and dynamically imports the real built `dist/entry-electron.js`.
  const harnessCode = `
    import { EventEmitter } from 'node:events';
    const parentPort = new EventEmitter();
    process.parentPort = parentPort;

    class MockPort extends EventEmitter {
      constructor() { super(); this.started = false; this.peer = null; this.queue = []; }
      start() {
        this.started = true;
        for (const data of this.queue.splice(0)) queueMicrotask(() => this.emit('message', { data }));
      }
      _deliver(data) {
        if (this.started) queueMicrotask(() => this.emit('message', { data }));
        else this.queue.push(data);
      }
      postMessage(data) { this.peer._deliver(data); }
      close() { this.emit('close'); this.peer.emit('close'); }
    }
    const p1 = new MockPort();
    const p2 = new MockPort();
    p1.peer = p2; p2.peer = p1;
    p2.start();

    await import(${JSON.stringify(ENTRY_ELECTRON)});
    // Deliver ui-port IMMEDIATELY (before async createKernel resolves) to prove zero startup race!
    const frames = [];
    p2.on('message', ({ data }) => frames.push(data));
    parentPort.emit('message', { data: { type: 'ui-port' }, ports: [p1] });

    p2.postMessage({ kind: 'req', id: 1, method: 'kernel/hello', params: { uiVersion: '0.1.0', contractVersion: ${JSON.stringify(CONTRACT_VERSION)} } });
    p2.postMessage({ kind: 'req', id: 2, method: 'task/create', params: { title: 'Electron 端口测试', projectDir: null, lead: { backend: 'claude-code', modelId: 'sonnet', effort: 'high' }, permission: 'ask' } });

    const deadline = Date.now() + 8000;
    while (frames.filter((f) => f.kind === 'res').length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    if (!p1.started) throw new Error('entry-electron did not call port.start()');
    process.stdout.write(JSON.stringify(frames) + '\\n');
    p2.close();
    process.kill(process.pid, 'SIGTERM');
  `;

  try {
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', harnessCode], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          SWARMIDE_DATA_DIR: path.join(tmpDir, 'data'),
          SWARMIDE_WORKTREE_ROOT: path.join(tmpDir, 'wt'),
          SWARMIDE_ROSTER_PATH: path.join(tmpDir, 'roster.md'),
          SWARMIDE_CLAUDE_BIN: '/nonexistent/claude',
          SWARMIDE_CODEX_BIN: '/nonexistent/codex',
          SWARMIDE_AGY_BIN: '/nonexistent/agy',
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += String(d)));
      child.stderr.on('data', (d) => (stderr += String(d)));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`electron harness exited ${code}: ${stderr}`));
        else resolve(stdout.trim());
      });
    });

    const frames = JSON.parse(out) as RpcFrame[];
    const helloRes = frames.find((f) => f.kind === 'res' && f.id === 1) as RpcResponseFrame | undefined;
    const createRes = frames.find((f) => f.kind === 'res' && f.id === 2) as RpcResponseFrame | undefined;
    const evts = frames.filter((f) => f.kind === 'evt') as RpcEventFrame[];
    assert.ok(helloRes && helloRes.ok);
    assert.ok(createRes && createRes.ok);
    assert.ok(evts.length >= 2);
    assert.equal(evts[0]!.eventSeq, 1);
    assert.equal(evts[1]!.eventSeq, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
