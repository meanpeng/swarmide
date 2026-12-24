import type { AbsPath } from '@swarmide/shared';
import type { PtySpawner } from '../terminal/manager';
import type { PidRegistry } from '../util/proc';
import type { CommandRunner } from './command-runner';
import type { AiCommandReviewer } from './decision-reviewer';
import type { Confine } from './environment-runner';

export interface OrchestratorOptions {
  dataDir?: AbsPath;
  experienceMirrorEnabled?: boolean;
  maxGlobalConcurrent?: number;
  maxPerBackendConcurrent?: number;
  maxReviewRounds?: number;
  maxCrashRestarts?: number;
  now?: () => number;
  aiReviewer?: AiCommandReviewer;
  /** Runs a lead-approved member command; tests inject a fake. */
  commandRunner?: CommandRunner;
  terminalSpawner?: PtySpawner;
  /** Confines a project's initialization command; tests inject one without the OS sandbox. */
  environmentConfine?: Confine;
  environmentTimeoutMs?: number;
  pids?: Pick<PidRegistry, 'add' | 'remove'>;
}
