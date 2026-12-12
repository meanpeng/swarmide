/**
 * Read-deny lists shared by every engine sandbox and by the kernel's own file listing: credential stores in the
 * user's home plus the kernel-owned entries of its data directory. Engine-neutral, so the orchestrator and the
 * composition root can use them without depending on a concrete adapter.
 */
import path from 'node:path';

/** Credential locations the sandbox must not let a command read (home-relative, expanded by the CLI). */
export const SANDBOX_DENY_READ: readonly string[] = [
  '~/.ssh',
  '~/.aws',
  '~/.gnupg',
  '~/.kube',
  '~/.netrc',
  '~/.npmrc',
  '~/.config/gh',
  '~/.git-credentials',
  '~/Library/Keychains',
  '~/.codex/auth.json',
  '~/.claude/.credentials.json',
  '~/.docker/config.json',
  '~/.config/gcloud',
  '~/.azure',
  '~/.pypirc',
  '~/.gemini/oauth_creds.json',
  '~/Library/Cookies',
  '~/Library/Application Support/Google/Chrome',
  '~/Library/Application Support/Microsoft Edge',
  // Credential stores no build reads routinely, and shell/REPL histories (pasted tokens). Config files that tools read
  // on every run (~/.m2/settings.xml, ~/.gradle/gradle.properties, ~/.yarnrc.yml, cargo credentials) stay readable:
  // denying them breaks ordinary builds in every seat.
  '~/.vault-token',
  '~/.pgpass',
  '~/.gem/credentials',
  '~/.terraform.d/credentials.tfrc.json',
  '~/.config/hub',
  '~/.config/op',
  '~/.password-store',
  '~/.config/doctl',
  '~/.local/share/keyrings',
  '~/.zsh_history',
  '~/.bash_history',
  '~/.python_history',
  '~/.node_repl_history',
  '~/.psql_history',
  '~/.mysql_history',
];

/**
 * Kernel-owned entries of the data directory no agent may read: the database (board, settings, the AI review key),
 * its backups, and the private CLI homes that hold copied login credentials. Worktrees and attachments under the same
 * directory stay readable, so the data directory itself is not denied. So does `agy-mcp` (`AGY_MCP_SCHEMA_DIR`): it
 * holds only the swarm MCP tool schemas agy members must read.
 */
const KERNEL_PROTECTED_ENTRIES: readonly string[] = [
  'kernel.sqlite',
  'kernel.sqlite-wal',
  'kernel.sqlite-shm',
  'backups',
  'codex-home',
  'agy-home',
  'pids.json',
  'Local Storage',
  'Session Storage',
  'Cookies',
  'Cookies-journal',
];

export function kernelProtectedPaths(dataDir: string): string[] {
  return KERNEL_PROTECTED_ENTRIES.map((e) => path.join(dataDir, e));
}

/** The full read-deny list for one adapter: the fixed credential stores plus the kernel's protected paths. */
export function sandboxDenyRead(extra: readonly string[] = []): string[] {
  return [...new Set([...SANDBOX_DENY_READ, ...extra])];
}
