import type { DatabaseSync } from 'node:sqlite';
import { BoardQueueRepo, type DeliveryRow } from './board-queue-repo';
import { defaultSqlDir, KernelDatabase, LEGACY_PATCH_TABLES, SCHEMA_VERSION, type DatabaseOptions } from './database';
import { ExperienceRepo, type ExperienceQueryFilter, type ScopeActiveCount } from './experience-repo';
import { RuntimeRepo } from './runtime-repo';
import { TalentRepo } from './talent-repo';
import { emptyCharter, TaskSeatRepo, type SeatExt, type TaskExt, type WorkspaceMember } from './task-seat-repo';
import { WorkflowRepo, type Brainstorm } from './workflow-repo';

export {
  BoardQueueRepo, defaultSqlDir, emptyCharter, ExperienceRepo, KernelDatabase, LEGACY_PATCH_TABLES, RuntimeRepo, SCHEMA_VERSION, TalentRepo, TaskSeatRepo, WorkflowRepo,
  type Brainstorm, type DatabaseOptions, type DeliveryRow, type ExperienceQueryFilter, type ScopeActiveCount, type SeatExt, type TaskExt, type WorkspaceMember,
};

type Pub<T> = { [K in keyof T]: T[K] };
type DbMethods = Pick<KernelDatabase, 'close' | 'pragma' | 'tx' | 'getMeta' | 'setMeta'>;

export interface Store extends DbMethods, Pub<TaskSeatRepo>, Pub<BoardQueueRepo>, Pub<WorkflowRepo>, Pub<RuntimeRepo>, Pub<TalentRepo> {}

function bindDelegates(target: Record<string, unknown>, sources: object[]): void {
  for (const src of sources) {
    for (const key of new Set([...Object.getOwnPropertyNames(Object.getPrototypeOf(src)), ...Object.getOwnPropertyNames(src)])) {
      if (key === 'constructor' || key === 'db' || key in target) continue;
      const val = (src as Record<string, unknown>)[key];
      if (typeof val === 'function') target[key] = (val as (...a: unknown[]) => unknown).bind(src);
    }
  }
}

export class Store {
  readonly kernelDb: KernelDatabase;
  readonly db: DatabaseSync;
  readonly rebuiltFromBackup: string | null;
  readonly tasks: TaskSeatRepo;
  readonly board: BoardQueueRepo;
  readonly workflow: WorkflowRepo;
  readonly runtime: RuntimeRepo;
  readonly talent: TalentRepo;
  readonly experience: ExperienceRepo;

  constructor(file: string, sqlDirOrOpts: string | DatabaseOptions = defaultSqlDir()) {
    this.kernelDb = new KernelDatabase(file, sqlDirOrOpts);
    this.db = this.kernelDb.db;
    this.rebuiltFromBackup = this.kernelDb.rebuiltFromBackup;
    this.tasks = new TaskSeatRepo(this.kernelDb);
    this.board = new BoardQueueRepo(this.kernelDb);
    this.workflow = new WorkflowRepo(this.kernelDb);
    this.runtime = new RuntimeRepo(this.kernelDb);
    this.talent = new TalentRepo(this.kernelDb);
    this.experience = new ExperienceRepo(this.kernelDb);
    bindDelegates(this as unknown as Record<string, unknown>, [this.kernelDb, this.tasks, this.board, this.workflow, this.runtime, this.talent]);
  }
}
