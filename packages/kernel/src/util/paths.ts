import fs from 'node:fs';
import path from 'node:path';
import type { AbsPath } from '@swarmide/shared';

export function normalizeProjectDir(dir: AbsPath): AbsPath {
  const resolved = path.resolve(dir);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}
