import type { ContextPaths } from '@swarmide/shared';
import { isLocalCredentialPath } from '../worktree/checkpoints';

const MAX_PATHS = 8;
const PATH_BUDGET = 420;

export function contextPaths(input: readonly string[]): ContextPaths {
  const eligible = new Set(
    input.filter((name) => {
      const relative = name.replace(/^\.\//, '');
      return (
        relative.trim() && !/^[~/]|^[A-Za-z]:|[\\\x00-\x1f\x7f]|(?:^|\/)\.\.(?:\/|$)/.test(relative) && !isLocalCredentialPath(relative)
      );
    }),
  );
  const paths: string[] = [];
  let budget = PATH_BUDGET;
  for (const name of eligible) {
    const size = JSON.stringify(name).length + 2;
    if (size > budget) continue;
    paths.push(name);
    budget -= size;
    if (paths.length >= MAX_PATHS) break;
  }
  return { paths, total: eligible.size };
}
