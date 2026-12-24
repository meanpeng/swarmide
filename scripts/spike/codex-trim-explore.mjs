// Explore which thread config keys trim heavy MCP servers / plugins without dropping the configured gateway (no model turn).
import { ndjsonProc, jsonRpc, scratch, BIN, sleep } from './lib.mjs';
import { workerTrimConfig } from './codex-probe.mjs';
const variants = {
  trimApps: { ...workerTrimConfig(), 'features.apps': false },
  appsPlugins: { ...workerTrimConfig(), 'features.apps': false, 'features.plugins': false },
  appsComputer: { ...workerTrimConfig(), 'features.apps': false, 'features.computer_use': false, 'features.browser_use': false },
};
const dir = scratch('codex-trim', { git: true });
const proc = ndjsonProc('codex-trim-explore', BIN.codex, ['app-server', '--listen', 'stdio://'], { cwd: dir });
const rpc = jsonRpc(proc);
await rpc.request('initialize', { clientInfo: { name: 'swarmide_spike', title: null, version: '0.0.0' }, capabilities: { experimentalApi: true, requestAttestation: false } });
rpc.notify('initialized');
const feats = await rpc.request('experimentalFeature/list', {}).catch((e) => ({ error: e.message }));
console.log('FEATURES', (feats.data || []).filter((f) => f.stage !== 'removed').map((f) => `${f.name}=${f.enabled}`).join(' '));
for (const [name, config] of Object.entries(variants)) {
  const t = await rpc.request('thread/start', { cwd: dir, approvalPolicy: 'never', sandbox: 'read-only', config }).catch((e) => ({ error: e.message }));
  if (t.error) { console.log(name, 'ERROR', t.error); continue; }
  await sleep(6000);
  const st = await rpc.request('mcpServerStatus/list', { threadId: t.thread.id }).catch((e) => ({ error: e.message }));
  const live = (st.data || []).filter((s) => s.runtimeStatus !== 'disabled').map((s) => `${s.name}:${s.runtimeStatus}:${Object.keys(s.tools || {}).length}`);
  console.log(name, 'provider', t.modelProvider, 'model', t.model, 'LIVE', live.join(' '), 'disabledPluginIds', JSON.stringify(t.disabledPluginIds));
}
await proc.close();
