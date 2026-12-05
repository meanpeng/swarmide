import type {
  AbsPath,
  ExperienceCleanupParams,
  ExperienceCreateParams,
  ExperienceEntry,
  ExperienceExportParams,
  ExperienceListParams,
  ExperienceScopeAlert,
} from '@swarmide/shared';

export interface WorkspaceExperienceState {
  workspaceKey: string | null;
  canonicalKey: string | null;
  entries: ExperienceEntry[];
  mirrorDir: AbsPath | null;
  seatHandles: string[];
  overThreshold: ExperienceScopeAlert[];
  loading: boolean;
  error: string | null;
}

export const EMPTY_EXPERIENCE_STATE: WorkspaceExperienceState = {
  workspaceKey: null,
  canonicalKey: null,
  entries: [],
  mirrorDir: null,
  seatHandles: [],
  overThreshold: [],
  loading: false,
  error: null,
};

export type ExperienceListQueryParams = Omit<ExperienceListParams, 'projectDir'> & { projectDir?: AbsPath };
export type ExperienceCreateInput = Omit<ExperienceCreateParams, 'projectDir'> & { projectDir?: AbsPath };
export type ExperienceCleanupInput = Omit<ExperienceCleanupParams, 'projectDir'> & { projectDir?: AbsPath };
export type ExperienceExportInput = Omit<ExperienceExportParams, 'projectDir'> & { projectDir?: AbsPath };

export function normalizeWorkspacePath(dir: string | null | undefined): string | null {
  if (typeof dir !== 'string' || dir.trim().length === 0) return null;
  if (/^\/+$/.test(dir)) return '/';
  if (/^[A-Za-z]:[\\/]+$/.test(dir)) return `${dir.slice(0, 2)}${dir[2]}`;
  if (/^[A-Za-z]:[\\/]/.test(dir) || dir.startsWith('\\\\')) return dir.replace(/[\\/]+$/, '');
  return dir.replace(/\/+$/, '');
}

export function isSameWorkspacePath(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeWorkspacePath(a);
  const nb = normalizeWorkspacePath(b);
  return na !== null && nb !== null && na === nb;
}

export function matchesActiveWorkspace(
  eventProjectDir: string | null | undefined,
  activeProjectDir: string | null | undefined,
  canonicalProjectDir: string | null | undefined,
): boolean {
  return (
    isSameWorkspacePath(eventProjectDir, activeProjectDir) ||
    isSameWorkspacePath(eventProjectDir, canonicalProjectDir)
  );
}
