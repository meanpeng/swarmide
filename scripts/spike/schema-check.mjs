// Verifies packages/kernel/src/db/schema.sql on Node's built-in node:sqlite:
// composite (task_id, seat_id) FKs reject cross-task references; inactive seats reject delivery.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { REPO, writeResult } from './lib.mjs';

const db = new DatabaseSync(':memory:');
db.exec(fs.readFileSync(path.join(REPO, 'packages/kernel/src/db/schema.sql'), 'utf8'));
db.exec('PRAGMA foreign_keys = ON');
const now = Date.now();
const expectFail = (label, sql, params = []) => {
  try { db.prepare(sql).run(...params); return { label, rejected: false }; }
  catch (e) { return { label, rejected: true, error: String(e.message).slice(0, 120) }; }
};
const charter = JSON.stringify({ responsibility: 'x', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] });
function mkTask(id) {
  db.exec('BEGIN');
  db.prepare(`INSERT INTO tasks(id,title,status,created_at,updated_at,lead_seat_id) VALUES (?,?,?,?,?,?)`).run(id, id, 'active', now, now, `${id}-lead`);
  db.prepare(`INSERT INTO seats(id,task_id,handle,role,charter_json,backend,model_id,permission,access,lifecycle,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(`${id}-lead`, id, '主理', 'lead', charter, 'claude-code', 'opus', 'ask', 'write', 'active', now);
  db.exec('COMMIT');
}
const seat = (task, id, handle, lifecycle = 'active') => db.prepare(`INSERT INTO seats(id,task_id,handle,role,charter_json,backend,model_id,permission,access,lifecycle,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, task, handle, 'member', charter, 'codex', 'gpt-6.2-astra', 'auto_edit', 'write', lifecycle, now);
const msg = (task, seq) => db.prepare(`INSERT INTO board_events(task_id,seq,kind,from_kind,body,created_at) VALUES (?,?,?,?,?,?)`).run(task, seq, 'user_message', 'user', 'hi', now);

mkTask('A'); mkTask('B');
seat('A', 'A-be', '后端大师');
seat('B', 'B-be', '后端大师'); // same handle in another task is fine
seat('A', 'A-old', '审查官', 'dismissed');
seat('A', 'A-prop', '点子王', 'proposed');
msg('A', 1); msg('B', 1);

const results = {
  sameHandleOtherTask: 'ok',
  validDelivery: (() => { db.prepare(`INSERT INTO deliveries(task_id,seq,seat_id,mode) VALUES ('A',1,'A-be','direct')`).run(); return 'ok'; })(),
  checks: [
    expectFail('cross-task delivery (task A msg -> task B seat)', `INSERT INTO deliveries(task_id,seq,seat_id,mode) VALUES ('A',1,'B-be','direct')`),
    expectFail('cross-task mention', `INSERT INTO board_mentions(task_id,seq,seat_id,start_at,end_at) VALUES ('A',1,'B-be',0,5)`),
    expectFail('delivery to dismissed seat', `INSERT INTO deliveries(task_id,seq,seat_id,mode) VALUES ('A',1,'A-old','direct')`),
    expectFail('delivery to proposed (not yet hired) seat', `INSERT INTO deliveries(task_id,seq,seat_id,mode) VALUES ('A',1,'A-prop','direct')`),
    expectFail('duplicate live handle in same task', `INSERT INTO seats(id,task_id,handle,role,charter_json,backend,model_id,permission,access,lifecycle,created_at) VALUES ('A-dup','A','后端大师','member','{}','codex','m','ask','read','active',${now})`),
    expectFail('second lead in a task', `INSERT INTO seats(id,task_id,handle,role,charter_json,backend,model_id,permission,access,lifecycle,created_at) VALUES ('A-lead2','A','主理2','lead','{}','codex','m','ask','read','active',${now})`),
    expectFail('assignment for other task seat', `INSERT INTO assignments(id,task_id,seat_id,brief,state,created_at,updated_at) VALUES ('as1','A','B-be','x','briefed',${now},${now})`),
    expectFail('policy auto-approving a hard gate', `INSERT INTO approvals(id,task_id,seat_id,session_id,backend,native_request_id,kind,title,hard_gate,state,decided_by,created_at) VALUES ('ap1','A','A-be','nosuch','codex','1','command','git push',1,'approved','policy',${now})`),
  ],
  reHireDismissedHandle: (() => { seat('A', 'A-new', '审查官'); return 'ok'; })(),
  fts: (() => { db.prepare(`INSERT INTO search_fts(task_id,seq,title,body) VALUES ('A',1,'导出修复','后端大师 修复导出 CSV 覆盖原账本')`).run(); return db.prepare(`SELECT task_id FROM search_fts WHERE search_fts MATCH ?`).all('覆盖原账本').length; })(),
};
results.allRejected = results.checks.every((c) => c.rejected);
// Prove the composite FK alone (not only the liveness trigger) blocks cross-task delivery.
db.exec('DROP TRIGGER deliveries_require_active');
results.fkOnlyCrossTask = expectFail('cross-task delivery with trigger dropped (pure composite FK)', `INSERT INTO deliveries(task_id,seq,seat_id,mode) VALUES ('A',1,'B-be','direct')`);
results.allRejected = results.allRejected && results.fkOnlyCrossTask.rejected;
writeResult('schema-check', results);
if (!results.allRejected) process.exit(1);
