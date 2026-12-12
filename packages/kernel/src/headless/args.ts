import fs from 'node:fs';
import path from 'node:path';
import type { BackendKind, Effort, ModelRef, PermissionProfile } from '@swarmide/shared';

export interface RunOptions {
  prompt: string;
  /** Git repository to run against. The run works on a fresh clone, never on this directory. */
  project: string | null;
  lead: ModelRef;
  permission: PermissionProfile;
  timeoutMs: number;
  /** Where events.jsonl and report.json go; null means a fresh temp directory. */
  out: string | null;
  /** Keep the run's kernel data directory (database and private CLI homes with copied credentials). */
  keepData: boolean;
  /** Models the lead may hire (every other listed model is disabled for hiring); null keeps the defaults. */
  hire: { backend: BackendKind; modelId: string }[] | null;
}

export const USAGE = `用法: swarmide-run (--prompt <文本> | --prompt-file <文件>) [选项]

在独立的临时数据目录里启动真实内核，建一个任务，向主控发送一条消息，
等会话停下后输出事件流和结果报告。不碰应用自己的数据目录，不做合入。

选项:
  --project <目录>      在该 Git 仓库的临时克隆上运行（默认：无项目目录）
  --lead <后端:模型[:档位]>  主控模型，默认 claude-code:sonnet:high
                        后端: claude-code | codex | antigravity
  --permission <档位>   主控权限: read_only | ask | auto_edit | full_access，默认 auto_edit
  --timeout <秒>        超时，默认 900
  --out <目录>          报告目录（默认：本次运行的临时目录）
  --hire <后端:模型,...>  只允许招聘这些模型，其余全部禁用（控制成本）
  --keep-data           保留内核数据目录（含数据库和复制的 CLI 登录凭证）

退出码: 0 完成 · 1 失败 · 2 需要人处理 · 3 超时 · 64 参数错误`;

export class UsageError extends Error {}

const BACKENDS: readonly BackendKind[] = ['claude-code', 'codex', 'antigravity'];
const EFFORTS: readonly Effort[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const PERMISSIONS: readonly PermissionProfile[] = ['read_only', 'ask', 'auto_edit', 'full_access'];
const VALUE_FLAGS: readonly string[] = ['--prompt', '--prompt-file', '--project', '--lead', '--permission', '--timeout', '--out', '--hire'];

function parseLead(raw: string): ModelRef {
  const [backend, modelId, effort, ...rest] = raw.split(':');
  if (!backend || !BACKENDS.includes(backend as BackendKind)) throw new UsageError(`后端无效: ${backend ?? ''}`);
  if (!modelId || rest.length) throw new UsageError(`模型格式应为 后端:模型[:档位]，收到 ${raw}`);
  if (effort !== undefined && !EFFORTS.includes(effort as Effort)) throw new UsageError(`档位无效: ${effort}`);
  return { backend: backend as BackendKind, modelId, effort: (effort as Effort | undefined) ?? null };
}

export function parseRunArgs(argv: readonly string[]): RunOptions | 'help' {
  const opts: RunOptions = {
    prompt: '',
    project: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: 'high' },
    permission: 'auto_edit',
    timeoutMs: 900_000,
    out: null,
    keepData: false,
    hire: null,
  };
  let prompt: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === '-h' || flag === '--help') return 'help';
    if (flag === '--keep-data') {
      opts.keepData = true;
      continue;
    }
    if (!VALUE_FLAGS.includes(flag)) throw new UsageError(`未知参数: ${flag}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${flag} 缺少参数`);
    i++;
    switch (flag) {
      case '--prompt':
        prompt = value;
        break;
      case '--prompt-file':
        prompt = fs.readFileSync(path.resolve(value), 'utf8');
        break;
      case '--project':
        opts.project = path.resolve(value);
        break;
      case '--lead':
        opts.lead = parseLead(value);
        break;
      case '--permission':
        if (!PERMISSIONS.includes(value as PermissionProfile)) throw new UsageError(`--permission 无效: ${value}`);
        opts.permission = value as PermissionProfile;
        break;
      case '--timeout': {
        const sec = Number(value);
        if (!Number.isFinite(sec) || sec <= 0) throw new UsageError(`--timeout 应为正数秒，收到 ${value}`);
        opts.timeoutMs = sec * 1000;
        break;
      }
      case '--out':
        opts.out = path.resolve(value);
        break;
      case '--hire':
        opts.hire = value.split(',').map((one) => {
          const ref = parseLead(one.trim());
          if (ref.effort !== null) throw new UsageError(`--hire 不接受档位: ${one}`);
          return { backend: ref.backend, modelId: ref.modelId };
        });
        break;
    }
  }
  if (!prompt?.trim()) throw new UsageError('需要 --prompt 或 --prompt-file');
  opts.prompt = prompt;
  return opts;
}
