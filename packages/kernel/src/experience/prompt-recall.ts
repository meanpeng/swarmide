import { type AbsPath, type ExperienceEntry, type ExperienceId, type Seat, type Task, type TaskId } from '@swarmide/shared';
import type { Store } from '../db/store';
import {
  DEFAULT_RECALL_LIMIT,
  EXPERIENCE_PRIORITY_NOTE,
  MAX_RECALL_LIMIT,
  extractRecallKeywords,
  extractRelativePathsFromText,
  formatRecalledExperiences,
  normalizeRecallPath,
  scorePathOverlap,
} from './recall';
import { resolveExperienceWorkspace } from './workspace';

export interface RecallTurnParams {
  task: Pick<Task, 'projectDir'>;
  seat: Pick<Seat, 'handle' | 'memberId' | 'role'> & { ephemeral?: boolean; charter?: Pick<Seat['charter'], 'ownedPaths'> };
  sessionId: string;
  text: string;
  paths?: readonly string[];
  limit?: number;
  /** When false, caller must invoke `result.commit()` after delivery succeeds to record session dedup. Default true. */
  autoCommit?: boolean;
}

interface RecalledExperienceEntry {
  entry: ExperienceEntry;
  matchedBy: 'path' | 'fts';
}

export interface RecallTurnResult {
  entries: ExperienceEntry[];
  items: RecalledExperienceEntry[];
  projectDir: AbsPath;
  text: string;
  commit(opts?: { trackSession?: boolean }): boolean;
}

export class ExperiencePromptRecall {
  private readonly sessionRecalled = new Map<string, Set<ExperienceId>>();

  constructor(private readonly store: Store) {}

  buildPromptSection(task: Task, seat: Seat): string | null {
    if (!task.projectDir) return null;
    const recording = seat.ephemeral
      ? '临时成员可查公共经验；发现跨任务暗坑时，把可复现的线索汇报给主控。'
      : '只在遇到可复现的返工根因、环境约束或明确的用户偏好时，用 experience_record 记一条跨任务可复用的经验。已写入项目规则或测试的内容无需重复记。';
    return `${EXPERIENCE_PRIORITY_NOTE}
按需用 experience_search 找经验，用 experience_get 查详情。${recording}`;
  }

  clearSessionRecall(sessionId: string): void {
    this.sessionRecalled.delete(sessionId);
  }

  async recallForTurn(params: RecallTurnParams): Promise<RecallTurnResult | null> {
    if (!params.task.projectDir) return null;
    const { normDir, repoKey } = await resolveExperienceWorkspace(params.task.projectDir);
    const limit = Math.min(Math.max(Math.trunc(params.limit ?? DEFAULT_RECALL_LIMIT), 1), MAX_RECALL_LIMIT);
    const seen = this.sessionRecalled.get(params.sessionId);
    const excludeIds: ExperienceId[] = seen ? [...seen] : [];

    const contextPathSet = new Set<string>();
    for (const raw of [...(params.paths ?? []), ...(params.seat.charter?.ownedPaths ?? [])]) {
      const n = normalizeRecallPath(raw);
      if (n) contextPathSet.add(n);
    }
    for (const p of extractRelativePathsFromText(params.text)) contextPathSet.add(p);
    const contextPaths = [...contextPathSet];

    const visibleHandle = params.seat.role === 'lead' ? params.seat.handle : null;
    const memberId = params.seat.memberId;
    const matchedItems: RecalledExperienceEntry[] = [];
    if (contextPaths.length > 0) {
      const scored = this.store.experience
        .listActiveVisibleWithPaths(normDir, visibleHandle, excludeIds, repoKey, memberId)
        .map((entry) => ({ entry, score: scorePathOverlap(contextPaths, entry.paths) }))
        .filter((x) => x.score > 0)
        .sort(
          (a, b) =>
            b.score - a.score ||
            (a.entry.pinned !== b.entry.pinned ? (a.entry.pinned ? -1 : 1) : 0) ||
            b.entry.updatedAt - a.entry.updatedAt ||
            a.entry.id.localeCompare(b.entry.id),
        );
      for (const item of scored.slice(0, limit)) matchedItems.push({ entry: item.entry, matchedBy: 'path' });
    }

    if (matchedItems.length < limit && params.text.trim()) {
      const keywords = extractRecallKeywords(params.text);
      if (keywords.length > 0) {
        const ftsHits = this.store.experience.searchRecallFts({
          projectDir: normDir,
          repoKey,
          seatHandle: visibleHandle,
          memberId,
          keywords,
          excludeIds: [...excludeIds, ...matchedItems.map((x) => x.entry.id)],
          limit: limit - matchedItems.length,
        });
        for (const entry of ftsHits) matchedItems.push({ entry, matchedBy: 'fts' });
      }
    }

    if (!matchedItems.length) return null;
    const matched = matchedItems.map((x) => x.entry),
      matchedIds = matched.map((e) => e.id);
    const text = formatRecalledExperiences(matched);
    if (!text) return null;

    let committed = false;
    const commit = (opts?: { trackSession?: boolean }): boolean => {
      if (committed) return false;
      committed = true;
      if (opts?.trackSession !== false) {
        const sessionSet =
          this.sessionRecalled.get(params.sessionId) ?? this.sessionRecalled.set(params.sessionId, new Set()).get(params.sessionId)!;
        for (const id of matchedIds) sessionSet.add(id);
      }
      return true;
    };

    if (params.autoCommit !== false) commit();
    return { entries: matched, items: matchedItems, projectDir: normDir, text, commit };
  }

  hasTaskSeatRecorded(taskId: TaskId, seatHandle: string): boolean {
    return this.store.experience.hasTaskSeatRecorded(taskId, seatHandle);
  }

  reflectionHintIfNeeded(task: Task, seatHandle: string, contextLabel: string): string | null {
    if (!task.projectDir || this.store.experience.hasTaskSeatRecorded(task.id, seatHandle)) return null;
    return `${contextLabel}；宁缺毋滥：单次实现的局部时序或代码细节留给注释与单测，仅当遇到跨任务会反复踩的暗坑、架构规矩、协作/排障套路或用户偏好时，才用 experience_record 记 1 条精炼经验（无此类发现请直接忽略）。`;
  }
}
