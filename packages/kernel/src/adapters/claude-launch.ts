import type { Effort, McpServerSpec, PermissionProfile } from '@swarmide/shared';
import { buildClaudeReadOnlySettings, buildClaudeSandboxSettings, type ClaudeSandboxInput } from './claude-sandbox';
import { SANDBOX_DENY_READ } from '../util/deny-read';

const CLAUDE_EFFORTS: ReadonlySet<Effort> = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const CLAUDE_READ_ONLY_TOOLS = 'Read,Glob,Grep';
/** Built-in Claude Code tools that overlap SwarmIDE orchestration, questioning, or worktree management (never disable TodoWrite/TaskCreate/TaskUpdate). */
export const CLAUDE_DISALLOWED_TOOLS: readonly string[] = [
  'AskUserQuestion',
  'Agent',
  'Task',
  'SendMessage',
  'ListAgents',
  'EnterWorktree',
  'ExitWorktree',
];

export interface ClaudeArgsInput {
  modelId: string;
  effort: Effort | null;
  permission: PermissionProfile;
  systemAppend: string | null;
  mcpServers: McpServerSpec[];
  trimUserExtensions: boolean;
  addDirs: string[];
  nativeId: string;
  resume: boolean;
  sandbox?: ClaudeSandboxInput | null;
  disallowedTools?: readonly string[];
  /** Read-deny list for read-only sessions (sandboxed sessions carry theirs in `sandbox`). */
  denyRead?: readonly string[];
}

export function webToolHost(toolName: string, input: Record<string, unknown>): string {
  if (toolName === 'WebSearch') return 'web-search';
  try {
    return new URL(String(input.url ?? '')).hostname;
  } catch {
    return '';
  }
}

export function buildClaudeArgs(o: ClaudeArgsInput): string[] {
  const args = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-prompts',
    'host',
    '--permission-prompt-tool',
    'stdio',
    '--model',
    o.modelId,
  ];
  const disallowed = [...new Set([...CLAUDE_DISALLOWED_TOOLS, ...(o.disallowedTools ?? [])])];
  if (disallowed.length > 0) args.push('--disallowedTools', disallowed.join(','));
  if (o.effort && CLAUDE_EFFORTS.has(o.effort)) args.push('--effort', o.effort);
  args.push(o.resume ? '--resume' : '--session-id', o.nativeId);
  if (o.systemAppend) args.push('--append-system-prompt', o.systemAppend);
  if (o.mcpServers.length > 0) {
    const mcpServers: Record<string, unknown> = {};
    for (const s of o.mcpServers) mcpServers[s.name] = { type: 'stdio', command: s.command, args: s.args, env: s.env };
    args.push('--mcp-config', JSON.stringify({ mcpServers }));
  }
  if (o.permission === 'read_only')
    args.push(
      '--tools',
      CLAUDE_READ_ONLY_TOOLS,
      '--settings',
      JSON.stringify(buildClaudeReadOnlySettings(o.denyRead ?? SANDBOX_DENY_READ)),
    );
  if (o.permission === 'read_only' || o.trimUserExtensions) args.push('--strict-mcp-config');
  if (o.permission === 'auto_edit') args.push('--permission-mode', 'acceptEdits');
  if (o.permission === 'auto_edit' && o.sandbox) args.push('--settings', JSON.stringify(buildClaudeSandboxSettings(o.sandbox)));
  if (o.permission === 'full_access') args.push('--permission-mode', 'bypassPermissions');
  for (const d of o.addDirs) args.push('--add-dir', d);
  return args;
}
