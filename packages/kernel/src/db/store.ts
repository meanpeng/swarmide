import { BoardQueueRepo } from './board-queue-repo';
import { defaultSqlDir, KernelDatabase, SCHEMA_VERSION, type DatabaseOptions, type StoreChange, type SyncResult } from './database';
import { ExperienceRepo } from './experience-repo';
import { GateRepo } from './gate-repo';
import { RuntimeRepo, type MergeIntent } from './runtime-repo';
import { ExecutionRepo } from './execution-repo';
import { emptyCharter, TaskSeatRepo, type WorkspaceMember } from './task-seat-repo';
import { SeatPlanRepo } from './seat-plan-repo';
import { TurnSummaryRepo } from './turn-summary-repo';
import { WorkflowRepo } from './workflow-repo';

export {
  BoardQueueRepo,
  defaultSqlDir,
  emptyCharter,
  ExperienceRepo,
  GateRepo,
  KernelDatabase,
  RuntimeRepo,
  SCHEMA_VERSION,
  ExecutionRepo,
  TaskSeatRepo,
  WorkflowRepo,
  type DatabaseOptions,
  type MergeIntent,
  type WorkspaceMember,
};

export class Store {
  private readonly kernelDb: KernelDatabase;
  readonly tasks: TaskSeatRepo;
  readonly board: BoardQueueRepo;
  readonly gates: GateRepo;
  readonly workflow: WorkflowRepo;
  readonly runtime: RuntimeRepo;
  readonly execution: ExecutionRepo;
  readonly experience: ExperienceRepo;
  readonly turnSummaries: TurnSummaryRepo;
  readonly seatPlans: SeatPlanRepo;

  constructor(file: string, sqlDirOrOpts: string | DatabaseOptions = defaultSqlDir()) {
    this.kernelDb = new KernelDatabase(file, sqlDirOrOpts);
    this.tasks = new TaskSeatRepo(this.kernelDb);
    this.board = new BoardQueueRepo(this.kernelDb);
    this.gates = new GateRepo(this.kernelDb, this.board);
    this.workflow = new WorkflowRepo(this.kernelDb);
    this.runtime = new RuntimeRepo(this.kernelDb);
    this.execution = new ExecutionRepo(this.kernelDb);
    this.experience = new ExperienceRepo(this.kernelDb);
    this.turnSummaries = new TurnSummaryRepo(this.kernelDb);
    this.seatPlans = new SeatPlanRepo(this.kernelDb);
  }

  static isInMemory(store: Store): boolean {
    return store.kernelDb.file === ':memory:';
  }

  close(): void {
    this.kernelDb.close();
  }
  pragma(name: string): unknown {
    return this.kernelDb.pragma(name);
  }
  tx<T>(fn: () => SyncResult<T>): T {
    return this.kernelDb.tx(fn);
  }
  onChange(listener: (change: StoreChange) => void) {
    return this.kernelDb.onChange(listener);
  }
  /** Defers `fn` until the outermost `tx()` commits (dropped on rollback; runs now outside a transaction). Use it to emit events. */
  afterCommit(fn: () => void): void {
    this.kernelDb.afterCommit(fn);
  }
  get inTransaction(): boolean {
    return this.kernelDb.inTransaction;
  }
  getMeta(key: string): string | null {
    return this.kernelDb.getMeta(key);
  }
  setMeta(key: string, value: string): void {
    this.kernelDb.setMeta(key, value);
  }
}
