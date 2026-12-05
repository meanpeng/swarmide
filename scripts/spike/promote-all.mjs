// Re-promote every raw capture in out/ into scrubbed fixtures (idempotent; no CLI calls).
import fs from 'node:fs';
import path from 'node:path';
import { OUT, FIXTURES, promote } from './lib.mjs';

const RULES = {
  claude: { isDelta: (m) => m.type === 'stream_event' && /delta/.test(m.event?.type || '') },
  codex: {
    isDelta: (m) => typeof m.method === 'string' && /delta|outputDelta|summaryPartAdded/i.test(m.method),
    // config/read dumps the whole user config; keep only the keys the spike reasons about.
    transform: (m) => {
      const c = m?.result?.config;
      if (!c || typeof c !== 'object') return m;
      const keep = { model: c.model, model_provider: c.model_provider, openai_base_url: c.openai_base_url, model_catalog_json: c.model_catalog_json, mcp_servers: c.mcp_servers && Object.keys(c.mcp_servers), features: c.features && Object.keys(c.features).length };
      return { ...m, result: { ...m.result, config: keep, __fixture_note: 'config trimmed to relevant keys' } };
    },
  },
  agy: { isDelta: (m) => m.method === 'session/update' && /chunk/.test(m.params?.update?.sessionUpdate || '') },
};
const SKIP = /explore|permx|trim-explore|resume-a$/;
fs.rmSync(FIXTURES, { recursive: true, force: true });
let n = 0;
for (const f of fs.readdirSync(OUT).filter((x) => x.endsWith('.jsonl')).sort()) {
  const name = f.replace(/\.jsonl$/, '');
  const backend = name.split('-')[0];
  if (!RULES[backend] || SKIP.test(name)) continue;
  promote(backend, name, RULES[backend]);
  n++;
}
console.log(`promoted ${n} captures -> ${path.relative(process.cwd(), FIXTURES)}`);
