import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { SeatId, TaskId } from '@swarmide/shared';
import { SwarmMcpServer, type McpCallerContext } from '../src/mcp/server';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUILT_SHIM = path.resolve(HERE, '../src/mcp/shim.js');

async function callShim(args: string[], requests: Record<string, unknown>[]): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BUILT_SHIM, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    const rl = readline.createInterface({ input: child.stdout });
    const replies: Record<string, unknown>[] = [];
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += String(d)));
    rl.on('line', (line) => {
      if (line.trim()) replies.push(JSON.parse(line) as Record<string, unknown>);
      if (replies.length >= requests.length) {
        child.stdin.end();
      }
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 && replies.length < requests.length) {
        reject(new Error(`shim exited ${code}: ${stderr}`));
      } else {
        resolve(replies);
      }
    });
    for (const r of requests) child.stdin.write(JSON.stringify(r) + '\n');
  });
}

test('swarm-mcp: 0600 unix socket, role-isolated tools, physical anti-impersonation and cross-task guard', async () => {
  const calls: { ctx: McpCallerContext; name: string; args: Record<string, unknown> }[] = [];
  const srv = new SwarmMcpServer(
    async (ctx, name, args) => {
      calls.push({ ctx, name, args });
      return { handledBy: ctx.seatId, task: ctx.taskId, role: ctx.role, tool: name };
    },
    { shimPath: BUILT_SHIM, nodeBin: process.execPath },
  );

  const sockPath = await srv.start();
  let tokenDir = '';
  try {
    // 1. Socket permissions MUST be 0600
    const mode = fs.statSync(sockPath).mode & 0o777;
    assert.equal(mode, 0o600);

    const taskA = 'tsk_alpha' as TaskId;
    const leadId = 'seat_lead' as SeatId;
    const workerId = 'seat_worker' as SeatId;

    // The seat token never travels in argv (visible to every local user via `ps`): the spec carries a 0600 file path.
    const leadSpec = srv.buildServerSpec(taskA, leadId, 'lead');
    const workerSpec = srv.buildServerSpec(taskA, workerId, 'member');
    const tokenFileOf = (args: string[]) => args[args.indexOf('--token-file') + 1]!;
    const leadGrant = { seatId: leadId, token: fs.readFileSync(tokenFileOf(leadSpec.args), 'utf8') };
    const workerGrant = { seatId: workerId, token: fs.readFileSync(tokenFileOf(workerSpec.args), 'utf8') };
    for (const [spec, grant] of [
      [leadSpec, leadGrant],
      [workerSpec, workerGrant],
    ] as const) {
      assert.ok(grant.token.length >= 32);
      assert.equal(spec.args.includes('--token'), false);
      assert.ok(!JSON.stringify(spec).includes(grant.token), 'token must not appear in the spawn spec');
      assert.equal(fs.statSync(tokenFileOf(spec.args)).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(tokenFileOf(spec.args))).mode & 0o777, 0o700);
    }
    tokenDir = path.dirname(tokenFileOf(leadSpec.args));
    const shimArgs = (args: string[]) => args.slice(1);

    // 2. Worker via stdio shim: cannot see or invoke lead-only tools
    const workerReplies = await callShim(shimArgs(workerSpec.args), [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'propose_staffing', arguments: { rows: [] } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'board_post', arguments: { to: ['主控'], text: 'hi' } } },
    ]);

    const workerTools = (workerReplies[1]!.result as { tools: { name: string }[] }).tools.map((t) => t.name);
    assert.ok(workerTools.includes('board_post'));
    assert.ok(workerTools.includes('request_command'));
    assert.ok(!workerTools.includes('propose_staffing'), 'worker must physically not see propose_staffing');
    assert.ok(!workerTools.includes('dismiss'), 'worker must physically not see dismiss');
    assert.ok(!workerTools.includes('assign'), 'worker must physically not see assign');

    // Forged worker call to propose_staffing is rejected
    const forgedPropose = workerReplies[2]!.result as { isError: boolean; content: { text: string }[] };
    assert.equal(forgedPropose.isError, true);
    assert.match(forgedPropose.content[0]!.text, /forbidden/i);

    // Valid worker call succeeds with server-bound identity
    const validPost = workerReplies[3]!.result as { isError: boolean; content: { text: string }[] };
    assert.equal(validPost.isError, false);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.ctx, { taskId: taskA, seatId: workerId, role: 'member' });

    // 3. Lead via stdio shim: sees and can call propose_staffing
    const leadReplies = await callShim(shimArgs(leadSpec.args), [
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'propose_staffing', arguments: { rows: [] } } },
    ]);
    const leadTools = (leadReplies[0]!.result as { tools: { name: string }[] }).tools.map((t) => t.name);
    assert.ok(leadTools.includes('propose_staffing'));
    assert.equal((leadReplies[1]!.result as { isError: boolean }).isError, false);

    // 4. Impersonation attempts: worker token paired with lead seatId -> unauthorized
    const impReply = await srv.handleRequest({
      id: 99,
      seatId: leadId,
      token: workerGrant.token,
      op: 'call_tool',
      name: 'propose_staffing',
      arguments: {},
    });
    assert.equal(impReply.ok, false);
    assert.match(impReply.error!.message, /unauthorized/i);

    // 5. Cross-task override in arguments -> forbidden
    const crossTask = await srv.handleRequest({
      id: 100,
      seatId: workerId,
      token: workerGrant.token,
      op: 'call_tool',
      name: 'board_post',
      arguments: { taskId: 'tsk_other', to: ['主控'], text: 'sneak' },
    });
    assert.equal(crossTask.ok, false);
    assert.match(crossTask.error!.message, /cross-task/i);

    // 6. Revoked token immediately rejected
    srv.revokeSeat(workerId);
    const revoked = await srv.handleRequest({
      id: 101,
      seatId: workerId,
      token: workerGrant.token,
      op: 'list_tools',
    });
    assert.equal(revoked.ok, false);
    assert.match(revoked.error!.message, /unauthorized/i);
    assert.equal(fs.existsSync(tokenFileOf(workerSpec.args)), false, 'revoking a seat deletes its token file');
  } finally {
    await srv.close();
    assert.equal(tokenDir !== '' && fs.existsSync(tokenDir), false, 'token directory removed on close');
    assert.equal(fs.existsSync(sockPath), false, 'socket file cleaned up on close');
  }
});
