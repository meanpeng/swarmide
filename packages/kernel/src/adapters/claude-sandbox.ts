/**
 * "沙箱兜底" for Claude Code (S0 §8): in `auto_edit` the CLI's own OS sandbox (seatbelt / bubblewrap) runs Bash and
 * auto-allows it, so interpreter scripts, heredocs and `npm run` never reach the host as approvals. Everything the
 * sandbox cannot contain still arrives as a control_request and goes through the kernel policy engine:
 * network access (`SandboxNetworkAccess`) and sandbox escapes (`dangerouslyDisableSandbox`).
 */
import type { SessionGrants } from '@swarmide/shared';
import fs from 'node:fs';
import os from 'node:os';
import { SANDBOX_DENY_READ } from '../util/deny-read';

/** Commands the CLI itself rejects in sandbox mode (the kernel never lets an agent commit anyway). */
const SANDBOX_DENY_RULES: readonly string[] = ['Bash(git commit:*)', 'Bash(git push:*)'];

/** Claude `Read(...)` deny rules for the same paths; the sandbox's `denyRead` covers Bash only. */
function claudeReadDenyRules(denyRead: readonly string[]): string[] {
  const pattern = (p: string) => (p.startsWith('/') ? `/${p}` : p);
  return denyRead.flatMap((p) => [`Read(${pattern(p)})`, `Read(${pattern(p)}/**)`]);
}

/** `--settings` for a read-only Claude session: no sandbox (no Bash), only the Read deny rules. */
export function buildClaudeReadOnlySettings(denyRead: readonly string[]): Record<string, unknown> {
  return { permissions: { deny: claudeReadDenyRules(denyRead) } };
}

export interface ClaudeSandboxInput {
  /** The seat's working directory (its worktree): the only project path commands may write. */
  cwd: string;
  /** Per-user temp dir (`$TMPDIR`, resolved): scratch space for tools. */
  tmpDir: string;
  /** Read-deny list; defaults to the fixed credential stores. */
  denyRead?: readonly string[];
  /** Hosts and local binding granted for the seat's open assignments (docs/CAPABILITY_GRANTS.md). */
  grants?: SessionGrants;
}

export function resolveTmpDir(env: Record<string, string | undefined>): string {
  const raw = env.TMPDIR || os.tmpdir();
  try {
    return fs.realpathSync(raw);
  } catch {
    return raw;
  }
}

/**
 * The `--settings` JSON for a sandboxed `auto_edit` session. Network is off except the hosts granted for the seat's
 * open assignments; any other host still comes back as a request. Local binding is off unless granted.
 */
export function buildClaudeSandboxSettings(i: ClaudeSandboxInput): Record<string, unknown> {
  return {
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      // A sandbox-blocked command may be retried by the model OUTSIDE the sandbox; that retry comes back to the
      // host as a Bash request with `dangerouslyDisableSandbox: true`, which the policy engine never auto-approves.
      allowUnsandboxedCommands: true,
      // Fail closed: if the sandbox cannot start the session errors out instead of running unconfined.
      failIfUnavailable: true,
      filesystem: {
        denyRead: [...(i.denyRead ?? SANDBOX_DENY_READ)],
        allowWrite: [...new Set([i.cwd, i.tmpDir])],
      },
      network: { allowedDomains: [...(i.grants?.hosts ?? [])], ...(i.grants?.localServer ? { allowLocalBinding: true } : {}) },
    },
    permissions: { deny: [...SANDBOX_DENY_RULES, ...claudeReadDenyRules(i.denyRead ?? SANDBOX_DENY_READ)] },
  };
}

/**
 * `claude sandbox status` prints one JSON line. `supported` is the platform verdict and `unavailableReason` says why
 * the sandbox cannot run here (e.g. missing bubblewrap); `available` / `installed` only describe the Windows installer.
 */
export function parseSandboxStatus(stdout: string): boolean {
  const line = stdout
    .trim()
    .split('\n')
    .find((l) => l.trim().startsWith('{'));
  if (!line) return false;
  try {
    const j = JSON.parse(line) as { supported?: unknown; unavailableReason?: unknown };
    return j.supported === true && (j.unavailableReason === null || j.unavailableReason === undefined);
  } catch {
    return false;
  }
}
