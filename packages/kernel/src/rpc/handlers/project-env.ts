import type { Coordinator } from '../../orchestrator/coordinator';
import type { DomainHandlers } from './types';

type ProjectEnvCommands =
  | 'projectEnv/get'
  | 'projectEnv/set'
  | 'projectEnv/trial'
  | 'projectEnv/worktree'
  | 'projectEnv/run'
  | 'projectEnv/cancel';

/** The only write path to the project environment settings: agents reach the kernel through MCP, which has no such tool. */
export function createProjectEnvHandlers({ environments }: Coordinator): DomainHandlers<ProjectEnvCommands> {
  return {
    'projectEnv/get': (p) => environments.project(p.projectDir),
    'projectEnv/set': ({ projectDir, ...config }) => environments.save(projectDir, config),
    'projectEnv/trial': (p) => environments.startTrial(p.projectDir),
    'projectEnv/worktree': (p) => environments.worktree(p.taskId, p.seatId),
    'projectEnv/run': (p) => environments.rerun(p.taskId, p.seatId),
    'projectEnv/cancel': (p) => environments.cancel(p.runId),
  };
}
