import type { CandidateId, Effort, FieldRecord, FieldRecordId, TalentCandidate, TaskId } from '@swarmide/shared';
import { j, pj, type KernelDatabase, type Row } from './database';

const toCandidate = (r: Row): TalentCandidate => ({
  id: r.id, name: r.name, model: { backend: r.backend, modelId: r.model_id, effort: (r.effort ?? null) as Effort | null },
  strengths: r.strengths, weaknesses: r.weaknesses, available: r.available === 1, rosterAnchor: r.roster_anchor ?? null,
});

const toFieldRecord = (r: Row): FieldRecord => ({
  id: r.id, candidateId: r.candidate_id, taskId: r.task_id ?? null, seatHandle: r.seat_handle, summary: r.summary,
  metrics: pj(r.metrics_json, { reviewRounds: null, blockersRaised: null, blockersUpheld: null, wallMinutes: null, outputTokens: null }),
  confirmedByUser: r.confirmed_by_user === 1, createdAt: r.created_at,
});

export class TalentRepo {
  constructor(private readonly db: KernelDatabase) {}

  upsertCandidate(c: TalentCandidate): void {
    this.db.run(
      `INSERT INTO talent_candidates(id,name,backend,model_id,effort,strengths,weaknesses,available,roster_anchor) VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, backend=excluded.backend, model_id=excluded.model_id, effort=excluded.effort,
         strengths=excluded.strengths, weaknesses=excluded.weaknesses, available=excluded.available, roster_anchor=excluded.roster_anchor`,
      c.id, c.name, c.model.backend, c.model.modelId, c.model.effort, c.strengths, c.weaknesses, c.available ? 1 : 0, c.rosterAnchor,
    );
  }
  candidates = (): TalentCandidate[] => this.db.all('SELECT * FROM talent_candidates ORDER BY backend, name').map(toCandidate);
  candidate = (id: CandidateId): TalentCandidate | null => { const r = this.db.get('SELECT * FROM talent_candidates WHERE id = ?', id); return r ? toCandidate(r) : null; };
  setCandidateAvailable = (id: CandidateId, available: boolean): void => { this.db.run('UPDATE talent_candidates SET available = ? WHERE id = ?', available ? 1 : 0, id); };
  insertFieldRecord(f: FieldRecord): void {
    this.db.run('INSERT INTO field_records(id,candidate_id,task_id,seat_handle,summary,metrics_json,confirmed_by_user,created_at) VALUES (?,?,?,?,?,?,?,?)', f.id, f.candidateId, f.taskId, f.seatHandle, f.summary, j(f.metrics), f.confirmedByUser ? 1 : 0, f.createdAt);
  }
  fieldRecord = (id: FieldRecordId): FieldRecord | null => { const r = this.db.get('SELECT * FROM field_records WHERE id = ?', id); return r ? toFieldRecord(r) : null; };
  fieldRecords = (taskId?: TaskId): FieldRecord[] =>
    (taskId ? this.db.all('SELECT * FROM field_records WHERE task_id = ? ORDER BY created_at', taskId) : this.db.all('SELECT * FROM field_records ORDER BY created_at')).map(toFieldRecord);
  updateFieldRecord(id: FieldRecordId, patch: { summary?: string; confirmedByUser?: boolean }): void {
    if (patch.summary !== undefined) this.db.run('UPDATE field_records SET summary = ? WHERE id = ?', patch.summary, id);
    if (patch.confirmedByUser !== undefined) this.db.run('UPDATE field_records SET confirmed_by_user = ? WHERE id = ?', patch.confirmedByUser ? 1 : 0, id);
  }
}
