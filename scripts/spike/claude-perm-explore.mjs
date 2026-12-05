// Explore Claude host permission handshake variants. node claude-perm-explore.mjs <variant>
import fs from 'node:fs';
import path from 'node:path';
import { ndjsonProc, scratch, BIN } from './lib.mjs';
const v = process.argv[2] || 'init';
const dir = scratch('claude-permx');
const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', 'sonnet'];
if (v === 'tool-stdio' || v === 'both') args.push('--permission-prompt-tool', 'stdio');
if (v !== 'none') args.push('--permission-prompts', 'host');
const p = ndjsonProc(`claude-permx-${v}`, BIN.claude, args, { cwd: dir });
p.on((m) => {
  if (m.type === 'control_request') {
    console.log('CONTROL_REQUEST', JSON.stringify(m).slice(0, 1500));
    p.send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { behavior: 'allow', updatedInput: m.request.input } } });
  } else if (m.type === 'control_response') console.log('CONTROL_RESPONSE', JSON.stringify(m).slice(0, 2500));
  else if (m.type === 'system' && m.subtype !== 'init') console.log('SYS', JSON.stringify(m).slice(0, 400));
});
if (v === 'init' || v === 'both') p.send({ type: 'control_request', request_id: 'init_1', request: { subtype: 'initialize', hooks: null } });
p.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Use the Write tool to create allowed.txt containing yes. Do not retry if denied.' }] } });
const r = await p.waitFor((m) => m.type === 'result', 120000);
await p.close();
console.log('RESULT', r.result, 'denials', JSON.stringify(r.permission_denials), 'exists', fs.existsSync(path.join(dir, 'allowed.txt')), 'stderr', p.stderr.slice(0, 300));
