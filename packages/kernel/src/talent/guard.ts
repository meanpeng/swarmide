import path from 'node:path';
import { KernelError } from '../errors';

/** Well-known library names that look like file names but are not source paths. */
const LIBRARY_NAMES = /\b(node|next|nuxt|vue|three|express|react|d3|chart|socket\.io|ember|backbone|deno)\.js\b/gi;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const RULES: { re: RegExp; reason: string }[] = [
  // Multi-segment POSIX absolute paths: ASCII (even adjacent to CJK, e.g. `查看/data/demo/readme`) and Unicode/CJK (e.g. `在 /研发/样例 下`).
  { re: /(^|[^A-Za-z0-9_.])\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/, reason: '本地绝对路径' },
  { re: /(^|[^\p{L}\p{N}_.])\/[\p{L}\p{N}_.-]+\/[\p{L}\p{N}_.-]+/u, reason: '本地绝对路径' },
  // Single-segment root paths with clear left & right boundaries (e.g. `查看 /LICENSE 后`, `读取 /.env`, `在 /研发 下核对`),
  // sparing normal slash lists like `前端/后端`, `1/2`, `GET / POST`.
  { re: /(^|[\s(（'"`=:：,，])\/(?:\.[\p{L}\p{N}_-]+|[\p{L}][\p{L}\p{N}_.-]+)(?=$|[\s)）'"`,，。；;：:])/u, reason: '本地绝对路径' },
  { re: /(^|[\s(（'"`=:：,，])\/(?:\.[A-Za-z0-9_-]+|[A-Za-z][A-Za-z0-9_.-]+)(?=[\u4e00-\u9fff])/, reason: '本地绝对路径' },
  { re: /(^|[^A-Za-z0-9_.])\/(Users|home|var|tmp|etc|opt|private|Volumes|mnt|root|usr|srv|data|workspace)\b/, reason: '本地绝对路径' },
  { re: /~\/|[A-Za-z]:\\/, reason: '本地绝对路径' },
  { re: /(^|[^A-Za-z0-9_])(packages|src|apps|lib|libs|test|tests|scripts|node_modules|dist|app|components|server|client)\/[A-Za-z0-9_.-]/, reason: '源码相对路径' },
  { re: /[A-Za-z0-9_-]+\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|php|cs|cpp|cc|hpp|vue|svelte|json|ya?ml|toml|sql|sh|lock)\b/i, reason: '源码文件名' },
  { re: /\b(https?|ftp|file|ssh):\/\/|\bwww\.[a-z0-9-]+\./i, reason: 'URL' },
  { re: /\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})/, reason: '疑似密钥' },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, reason: '疑似密钥' },
  { re: /\b(api[_-]?key|access[_-]?token|secret|password|passwd|bearer)\s*[:=：]\s*\S+/i, reason: '疑似凭证' },
  { re: /[A-Za-z0-9+/_-]{32,}/, reason: '疑似令牌或哈希串' },
];

export interface ProfileTextContext {
  /** Project directories of the involved task(s); their last segment must not leak into global résumés. */
  projectDirs?: readonly (string | null | undefined)[];
}

/**
 * Global résumé text must describe model behaviour only: reject anything that pins it to a machine, repo or secret.
 * Returns the normalized single-line text.
 */
export function checkProfileText(raw: unknown, maxLen: number, label: string, ctx: ProfileTextContext = {}): string {
  const text = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (!text) throw new KernelError('bad_request', `${label}不能为空`);
  if ([...text].length > maxLen) throw new KernelError('bad_request', `${label}不能超过 ${maxLen} 字（当前 ${[...text].length} 字）`);
  const probe = text.replace(LIBRARY_NAMES, ' ');
  for (const { re, reason } of RULES) {
    if (re.test(probe)) throw new KernelError('bad_request', `${label}包含${reason}；模型简历是跨项目共享的全局记录，只描述模型行为倾向，请改写后重试`);
  }
  const lower = probe.toLowerCase();
  for (const dir of ctx.projectDirs ?? []) {
    if (!dir) continue;
    const origBase = path.basename(dir.replace(/[\\/]+$/, ''));
    const base = origBase.toLowerCase();
    const len = [...base].length;
    const hasCjk = /[\u4e00-\u9fff]/.test(base);
    let leaked = false;
    if (hasCjk ? len >= 2 : len >= 3) {
      leaked = lower.includes(base);
    } else if (len === 2) {
      // Short 2-char ASCII project names (e.g. `QX`, `db`): match under explicit pre/post project context or exact-case standalone code.
      const esc = escapeRe(origBase);
      const preCtx = new RegExp(`(?:项目|仓库|工程|目录|repo|project)\\s*[「『"'《(（【\\s]*${esc}(?=$|[^A-Za-z0-9_])`, 'i');
      const postCtx = new RegExp(`(?<![A-Za-z0-9_])${esc}[」』"'》)）】\\s]*(?:项目|仓库|工程|目录|\\s+(?:repo|project)\\b)`, 'i');
      const codeRe = /[A-Z0-9]/.test(origBase) ? new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`) : null;
      leaked = preCtx.test(probe) || postCtx.test(probe) || Boolean(codeRe?.test(probe));
    }
    if (leaked) {
      throw new KernelError('bad_request', `${label}包含当前项目目录名「${origBase}」；模型简历不得出现项目标识，请改写后重试`);
    }
  }
  return text;
}
