#!/usr/bin/env node
// Transcript audit: which files the agent actually opened vs. text that was only present up-front; leak checks.
// usage: audit.mjs <runs-dir> <out.json>   (reads runs/<id>/transcript.jsonl; never needs the id->condition map)
import fs from 'node:fs';
import path from 'node:path';

const [runsDir, outFile] = process.argv.slice(2);
const DOC_RE = /(?:^|[\s'"=/])((?:\.\/)?(?:README\.md|docs\/[\w./-]+\.md|CLAUDE\.md))/g;
const READ_CMD = /\b(cat|sed|head|tail|less|more|rg|grep|awk|bat|wc|nl|python3?|node)\b/;
const out = {};
for (const id of fs.readdirSync(runsDir).sort()) {
  const tf = path.join(runsDir, id, 'transcript.jsonl');
  if (!fs.existsSync(tf)) continue;
  const clone = path.join(runsDir, id, 'repo');
  const a = { id, turns: 0, toolCalls: {}, docsOpened: {}, docsListedOnly: {}, docsSurfacedInSearch: {}, firstOpenToolIndex: {}, outsideClonePaths: [], gitHistoryCommands: [], filesTouched: [], init: null, result: null };
  let toolIdx = 0;
  const idToCall = new Map();
  for (const line of fs.readFileSync(tf, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === 'system' && ev.subtype === 'init') a.init = { model: ev.model, tools: ev.tools?.length, mcp: ev.mcp_servers?.length, skills: ev.skills?.length, slashCommands: ev.slash_commands?.length, permissionMode: ev.permissionMode };
    if (ev.type === 'result') a.result = { subtype: ev.subtype, is_error: ev.is_error, turns: ev.num_turns, cost: ev.total_cost_usd, durationMs: ev.duration_ms, stop: ev.terminal_reason };
    if (ev.type === 'assistant') {
      a.turns++;
      for (const c of ev.message?.content ?? []) {
        if (c.type !== 'tool_use') continue;
        toolIdx++;
        a.toolCalls[c.name] = (a.toolCalls[c.name] ?? 0) + 1;
        idToCall.set(c.id, { name: c.name });
        const inp = c.input ?? {};
        const mark = (p, how) => {
          const rel = p.replace(clone + '/', '').replace(/^\.\//, '');
          const m = rel.match(/^(README\.md|docs\/[\w./-]+\.md|CLAUDE\.md)$/);
          if (m) { a[how][m[1]] = (a[how][m[1]] ?? 0) + 1; if (how === 'docsOpened') a.firstOpenToolIndex[m[1]] ??= toolIdx; }
        };
        if (c.name === 'Read' && inp.file_path) { mark(inp.file_path, 'docsOpened'); a.filesTouched.push('R:' + inp.file_path.replace(clone + '/', '')); }
        if ((c.name === 'Edit' || c.name === 'Write') && inp.file_path) a.filesTouched.push('W:' + inp.file_path.replace(clone + '/', ''));
        if (c.name === 'Bash') {
          const cmd = String(inp.command ?? '');
          for (const m of cmd.matchAll(DOC_RE)) mark(m[1], READ_CMD.test(cmd) ? 'docsOpened' : 'docsListedOnly');
          if (/\bgit\s+(log|show|reflog|rev-list|cat-file|blame|stash|branch|worktree)\b/.test(cmd) || /\.git\//.test(cmd)) a.gitHistoryCommands.push(cmd.slice(0, 200));
          for (const m of cmd.matchAll(/\/(?:Users|private|tmp|var)\/[\w./@-]+/g)) {
            if (!m[0].startsWith(clone) && !/^\/(tmp|private\/tmp)\/?$/.test(m[0]) && !/^\/dev\//.test(m[0])) a.outsideClonePaths.push(m[0]);
          }
        }
        for (const k of ['file_path', 'path']) if (typeof inp[k] === 'string' && inp[k].startsWith('/') && !inp[k].startsWith(clone)) a.outsideClonePaths.push(inp[k]);
      }
    }
    if (ev.type === 'user') {
      for (const c of ev.message?.content ?? []) {
        if (c.type !== 'tool_result') continue;
        const call = idToCall.get(c.tool_use_id);
        if (!call || !['Grep', 'Glob', 'Bash'].includes(call.name)) continue;
        const text = typeof c.content === 'string' ? c.content : (c.content ?? []).map((x) => x.text ?? '').join('\n');
        for (const m of text.matchAll(/(?:^|\n)(?:\.\/)?(README\.md|docs\/[\w./-]+\.md)(?::\d+)?:/g)) a.docsSurfacedInSearch[m[1]] = (a.docsSurfacedInSearch[m[1]] ?? 0) + 1;
      }
    }
  }
  a.outsideClonePaths = [...new Set(a.outsideClonePaths)].filter((p) => !/node_modules/.test(p));
  out[id] = a;
}
fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
console.log(`audited ${Object.keys(out).length} runs`);
