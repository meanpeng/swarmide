import type { SearchHit, TaskId } from '@swarmide/shared';
import type { KernelDatabase } from './database';

const snippetAround = (body: string, q: string) => {
  const i = body.indexOf(q);
  return i < 0 ? body.slice(0, 60) : (i > 20 ? '…' : '') + body.slice(Math.max(0, i - 20), i + q.length + 40);
};

/** Full-text search over task titles and board bodies (`search_fts`), with a LIKE fallback for short queries. */
export class BoardSearchRepo {
  constructor(private readonly db: KernelDatabase) {}

  reindexTaskTitle(taskId: TaskId, title: string): void {
    this.db.run('DELETE FROM search_fts WHERE task_id = ? AND seq IS NULL', taskId);
    this.db.run('INSERT INTO search_fts(task_id, seq, title, body) VALUES (?,?,?,?)', taskId, null, title, title);
    this.db.run('UPDATE search_fts SET title = ? WHERE task_id = ?', title, taskId);
  }

  search(query: string, limit: number): SearchHit[] {
    const q = query.trim();
    if (!q) return [];
    if ([...q].length >= 3) {
      return this.db
        .all(
          "SELECT task_id, seq, title, snippet(search_fts, 3, '[', ']', '…', 12) AS snip FROM search_fts WHERE search_fts MATCH ? ORDER BY rank LIMIT ?",
          `"${q.replace(/"/g, '""')}"`,
          limit,
        )
        .map((r) => ({ taskId: r.task_id, seq: r.seq ?? null, title: r.title, snippet: r.snip }));
    }
    const like = `%${q.replace(/[%_\\]/g, (c) => '\\' + c)}%`;
    const titles = this.db
      .all("SELECT id, title FROM tasks WHERE title LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT ?", like, limit)
      .map((r) => ({ taskId: r.id, seq: null, title: r.title, snippet: r.title }));
    const events = this.db
      .all(
        "SELECT b.task_id, b.seq, t.title, b.body FROM (SELECT * FROM board_events ORDER BY created_at DESC LIMIT 5000) b JOIN tasks t ON t.id = b.task_id WHERE b.body LIKE ? ESCAPE '\\' ORDER BY b.created_at DESC LIMIT ?",
        like,
        limit,
      )
      .map((r) => ({ taskId: r.task_id, seq: r.seq, title: r.title, snippet: snippetAround(String(r.body), q) }));
    return [...titles, ...events].slice(0, limit) as SearchHit[];
  }
}
