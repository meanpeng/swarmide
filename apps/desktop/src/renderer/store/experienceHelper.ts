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

type OptionalProjectDir<T> = Omit<T, 'projectDir'> & { projectDir?: AbsPath };
export type ExperienceListQueryParams = OptionalProjectDir<ExperienceListParams>;
export type ExperienceCreateInput = OptionalProjectDir<ExperienceCreateParams>;
export type ExperienceCleanupInput = OptionalProjectDir<ExperienceCleanupParams>;
export type ExperienceExportInput = OptionalProjectDir<ExperienceExportParams>;

export function normalizeWorkspacePath(dir: string | null | undefined): string | null {
  if (typeof dir !== 'string' || !dir.trim()) return null;
  if (/^\/+$/.test(dir)) return '/';
  if (/^[A-Za-z]:[\\/]+$/.test(dir)) return `${dir.slice(0, 2)}${dir[2]}`;
  if (/^[A-Za-z]:[\\/]/.test(dir) || dir.startsWith('\\\\')) return dir.replace(/[\\/]+$/, '');
  return dir.replace(/\/+$/, '');
}

export function isSameWorkspacePath(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeWorkspacePath(a);
  return na !== null && na === normalizeWorkspacePath(b);
}

export const matchesActiveWorkspace = (
  eventProjectDir: string | null | undefined,
  activeProjectDir: string | null | undefined,
  canonicalProjectDir: string | null | undefined,
): boolean => isSameWorkspacePath(eventProjectDir, activeProjectDir) || isSameWorkspacePath(eventProjectDir, canonicalProjectDir);
