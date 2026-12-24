import fs from 'node:fs';
import path from 'node:path';
import type { AbsPath, EnvironmentSuggestion } from '@swarmide/shared';

type Rule = readonly [file: string, command: string];

/** First match per group wins. Commands keep lockfiles unchanged, so initialization never shows up in a delivery. */
const GROUPS: readonly (readonly Rule[])[] = [
  [
    ['uv.lock', 'uv sync --frozen'],
    ['poetry.lock', 'poetry install'],
    ['requirements.txt', 'python3 -m venv .venv && .venv/bin/python -m pip install -r requirements.txt'],
    ['pyproject.toml', 'python3 -m venv .venv && .venv/bin/python -m pip install -e .'],
  ],
  [
    ['pnpm-lock.yaml', 'pnpm install --frozen-lockfile'],
    ['bun.lock', 'bun install --frozen-lockfile'],
    ['bun.lockb', 'bun install --frozen-lockfile'],
    ['.yarnrc.yml', 'yarn install --immutable'],
    ['yarn.lock', 'yarn install --frozen-lockfile'],
    ['package-lock.json', 'npm ci'],
    ['npm-shrinkwrap.json', 'npm ci'],
    ['package.json', 'npm install --no-package-lock'],
  ],
  [['go.mod', 'go mod download']],
  [['Cargo.lock', 'cargo fetch --locked']],
  [['Gemfile.lock', 'bundle install']],
  [['composer.lock', 'composer install']],
];

/** Suggests commands from file names in the project root. Contents are not read and nothing is run. */
export function suggestEnvironmentCommands(repoRoot: AbsPath): EnvironmentSuggestion[] {
  const isFile = (name: string) => fs.lstatSync(path.join(repoRoot, name), { throwIfNoEntry: false })?.isFile() ?? false;
  return GROUPS.flatMap((group) => {
    const hit = group.find(([file]) => isFile(file));
    return hit ? [{ source: hit[0], command: hit[1] }] : [];
  });
}
