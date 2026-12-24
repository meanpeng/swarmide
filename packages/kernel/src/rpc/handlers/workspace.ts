import { localBranches, recentCommits, commitPatch } from '../../worktree/branches';
import type { Coordinator } from '../../orchestrator/coordinator';
import { listWorkspaceDir, readWorkspaceFilePreview } from '../../worktree/filePreview';
import { ghChecks, ghPrCreate, gitPush } from '../../worktree/remote';
import { commitWorkspace, getGitWorkspaceStatus, listWorkspaceFiles, revertWorkspaceFile } from '../../worktree/workspace';
import type { DomainHandlers } from './types';

type WorkspaceCommands =
  | 'workspace/files'
  | 'git/status'
  | 'git/commit'
  | 'git/revert'
  | 'git/initPreview'
  | 'git/initApply'
  | 'terminal/open'
  | 'terminal/list'
  | 'terminal/history'
  | 'terminal/write'
  | 'terminal/resize'
  | 'terminal/close'
  | 'git/branches'
  | 'git/switchBranch'
  | 'git/createBranch'
  | 'git/pull'
  | 'git/history'
  | 'git/patch'
  | 'git/push'
  | 'git/prCreate'
  | 'git/checks'
  | 'workspace/readFile'
  | 'workspace/listDir';

export function createWorkspaceHandlers(o: Coordinator): DomainHandlers<WorkspaceCommands> {
  return {
    'workspace/files': (p) => listWorkspaceFiles(p.projectDir, p.limit),
    'git/status': (p) => getGitWorkspaceStatus(p.projectDir),
    'git/commit': (p) => commitWorkspace(p.projectDir, p.message, p.paths),
    'git/revert': (p) => revertWorkspaceFile(p.projectDir, p.path, p.expectedFingerprint),
    'git/initPreview': (p) => o.previewGitInit(p.projectDir),
    'git/initApply': (p) => o.applyGitInit(p),
    'terminal/open': (p) => o.openTerminal(p),
    'terminal/list': (p) => o.terminals.list((p ?? {}).taskId),
    'terminal/history': (p) => o.terminals.history(p.terminalId),
    'terminal/write': (p) => o.terminals.write(p.terminalId, p.data),
    'terminal/resize': (p) => o.terminals.resize(p.terminalId, p.cols, p.rows),
    'terminal/close': (p) => o.terminals.close(p.terminalId),
    'git/branches': (p) => localBranches(p.projectDir),
    'git/switchBranch': (p) => o.worktrees.changeBranch(p.projectDir, { branch: p.branch, create: false }),
    'git/createBranch': (p) => o.worktrees.changeBranch(p.projectDir, { branch: p.branch, create: true }),
    'git/pull': (p) => o.worktrees.changeBranch(p.projectDir, null),
    'git/history': (p) => recentCommits(p.projectDir),
    'git/patch': (p) => commitPatch(p.projectDir, p.sha),
    'git/push': (p) => gitPush(p.projectDir, p.remote),
    'git/prCreate': (p) => ghPrCreate(p.projectDir, p),
    'git/checks': (p) => ghChecks(p.projectDir),
    'workspace/readFile': (p) => readWorkspaceFilePreview(p.projectDir, p.path),
    'workspace/listDir': (p) => listWorkspaceDir(p.projectDir, p.path),
  };
}
