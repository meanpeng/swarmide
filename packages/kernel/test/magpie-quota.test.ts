import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fetchMagpieQuotas, parseMagpieQuotasPayload, parseWindowMinutes, resolveMagpieGateway } from '../src/adapters/magpie-quota';
import { labelQuotaAccounts } from '../src/orchestrator/sessions/quota-accounts';
import { memoryKernel } from './helpers/kernel';

test('magpie-quota: parses config.toml gateway and multi-account quotas payload', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-magpie-'));
  try {
    // 无 config.toml 时返回 null
    assert.equal(resolveMagpieGateway(dir), null);

    // 存在 [model_providers.magpie] 配置时解析本地网关
    fs.writeFileSync(
      path.join(dir, 'config.toml'),
      [
        'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"',
        '[model_providers.magpie]',
        'base_url = "http://127.0.0.1:3425/v1"',
        'experimental_bearer_token = "secret-magpie"',
      ].join('\n'),
    );
    const gw = resolveMagpieGateway(dir);
    assert.deepEqual(gw, {
      origin: 'http://127.0.0.1:3425',
      quotasUrl: 'http://127.0.0.1:3425/v1/magpie/quotas',
      bearerToken: 'secret-magpie',
    });

    // magpie 把 provider 段写成 custom 时仍能识别；非 magpie 的本地 provider 不认
    const custom = (token: string) =>
      fs.writeFileSync(
        path.join(dir, 'config.toml'),
        ['[model_providers.custom]', 'base_url = "http://127.0.0.1:3425/v1"', `experimental_bearer_token = "${token}"`].join('\n'),
      );
    custom('magpie');
    assert.equal(resolveMagpieGateway(dir)?.origin, 'http://127.0.0.1:3425');
    custom('other');
    assert.equal(resolveMagpieGateway(dir), null);
    custom('magpie');

    // 解析窗口分钟数
    assert.equal(parseWindowMinutes('5 hours'), 300);
    assert.equal(parseWindowMinutes('7 days'), 10080);
    assert.equal(parseWindowMinutes('30 mins'), 30);

    // 解析多账号 codex + 单账号 claude，自动忽略非 subscription 的 balance 项并脱敏
    const payload = {
      data: [
        {
          provider: 'claude',
          kind: 'subscription',
          plan: 'pro',
          user: 'alice@example.com',
          readAt: '2026-12-05T10:00:00Z',
          windows: [
            { name: '5 hours', used: 100, remaining: 0, resetsAt: '2026-12-05T13:00:00Z' },
            { name: '7 days', used: 40, remaining: 60, resetsAt: '2026-12-10T03:00:00Z' },
          ],
        },
        {
          provider: 'codex',
          kind: 'subscription',
          plan: 'plus',
          user: 'acct1@example.com',
          readAt: '2026-12-05T11:00:00Z',
          windows: [
            { name: '5 hours', used: 0, remaining: 100, resetsAt: '2026-12-05T16:00:00Z' },
            { name: '7 days', used: 15, remaining: 85, resetsAt: '2026-12-12T00:00:00Z' },
          ],
        },
        {
          provider: 'codex',
          kind: 'subscription',
          plan: 'plus',
          user: 'acct2@example.com',
          readAt: '2026-12-05T11:01:00Z',
          windows: [
            { name: '5 hours', used: 100, remaining: 0, resetsAt: '2026-12-05T13:30:00Z' },
            { name: '7 days', used: 70, remaining: 30, resetsAt: '2026-12-10T00:00:00Z' },
          ],
        },
        {
          provider: 'deepseek',
          kind: 'balance',
          windows: [],
        },
      ],
    };

    const parsed = parseMagpieQuotasPayload(payload, 1000);
    assert.equal(parsed.codex?.length, 2);
    assert.equal(parsed.codex?.[0]?.group, '账号 1 · Plus');
    assert.equal(parsed.codex?.[1]?.group, '账号 2 · Plus');
    assert.equal(parsed.codex?.[0]?.windows[0]?.windowMinutes, 300);
    assert.equal(parsed.codex?.[0]?.windows[0]?.usedFraction, 0);
    assert.equal(parsed.codex?.[1]?.windows[0]?.status, 'exhausted');
    // 确认不包含邮箱等敏感信息
    assert.equal(JSON.stringify(parsed).includes('example.com'), false);

    assert.equal(parsed['claude-code']?.length, 1);
    assert.equal(parsed['claude-code']?.[0]?.group, null);
    assert.equal(parsed['claude-code']?.[0]?.windows[0]?.status, 'exhausted');

    // fetchMagpieQuotas 正常返回 & 失败优雅回退 null
    const res = await fetchMagpieQuotas({
      codexHome: dir,
      fetchFn: (async () => ({ ok: true, json: async () => payload })) as unknown as typeof fetch,
    });
    assert.equal(res?.byBackend.codex?.length, 2);

    const failRes = await fetchMagpieQuotas({
      codexHome: dir,
      fetchFn: (async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch,
    });
    assert.equal(failRes, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('replaceBackendQuotas clears stale groups and check_resources reports multi-account pool availability', async (t) => {
  const k = await memoryKernel(t);
  // 先插入旧的单账号快照，再替换为多账号快照，确保旧的 grp='' 不会残留
  k.store.runtime.insertQuota({
    backend: 'codex',
    group: null,
    plan: 'Plus',
    provenance: 'reported',
    fetchedAt: 100,
    windows: [{ name: 'primary', windowMinutes: 300, usedFraction: 0.9, resetsAt: null, status: 'warning' }],
  });
  k.store.runtime.replaceBackendQuotas('codex', [
    {
      backend: 'codex',
      group: '账号 1 · Plus',
      plan: 'Plus',
      provenance: 'reported',
      fetchedAt: 200,
      windows: [{ name: '5 hours', windowMinutes: 300, usedFraction: 1, resetsAt: null, status: 'exhausted' }],
    },
    {
      backend: 'codex',
      group: '账号 2 · Plus',
      plan: 'Plus',
      provenance: 'reported',
      fetchedAt: 200,
      windows: [{ name: '5 hours', windowMinutes: 300, usedFraction: 0.1, resetsAt: null, status: 'allowed' }],
    },
  ]);
  const codexSnaps = k.store.runtime.latestQuotas().filter((q) => q.backend === 'codex');
  assert.equal(codexSnaps.length, 2);
  assert.deepEqual(
    codexSnaps.map((s) => s.group),
    ['账号 1 · Plus', '账号 2 · Plus'],
  );

  // 主控调用 check_resources（refresh: false 直接读缓存）
  const created = await k.orchestrator.createTask({
    title: '资源探测',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'ask',
  });
  const leadId = created.seats[0]!.id;
  const out = (await k.orchestrator.handleMcpTool({ taskId: created.task.id, seatId: leadId, role: 'lead' }, 'check_resources', {
    refresh: false,
  })) as {
    backends: Array<{ backend: string; available: boolean | null; poolCount: number; availablePoolCount: number }>;
    activeSeats: Array<{ handle: string; role: string }>;
  };
  const codexInfo = out.backends.find((b) => b.backend === 'codex')!;
  assert.equal(codexInfo.poolCount, 2);
  assert.equal(codexInfo.availablePoolCount, 1);
  assert.equal(codexInfo.available, true);
  assert.equal(out.activeSeats.length, 1);
  assert.equal(out.activeSeats[0]?.role, 'lead');

  // 普通成员不允许调用 check_resources
  await assert.rejects(
    () => k.orchestrator.handleMcpTool({ taskId: created.task.id, seatId: leadId, role: 'member' }, 'check_resources', { refresh: false }),
    /lead role required/i,
  );
});

test('quota account numbers stay with the account when the source reorders, adds or drops accounts', async (t) => {
  const k = await memoryKernel(t);
  const label = (...keys: string[]) =>
    labelQuotaAccounts(
      k.store,
      'codex',
      keys.map((accountKey) => ({
        backend: 'codex' as const,
        accountKey,
        group: null,
        plan: accountKey.toUpperCase(),
        provenance: 'reported' as const,
        fetchedAt: 1,
        windows: [],
      })),
    ).map((s) => s.group);
  assert.deepEqual(label('a', 'b'), ['账号 1 · A', '账号 2 · B']);
  assert.deepEqual(label('c', 'b', 'a'), ['账号 1 · A', '账号 2 · B', '账号 3 · C']);
  assert.deepEqual(label('c'), ['账号 3 · C']);
});
