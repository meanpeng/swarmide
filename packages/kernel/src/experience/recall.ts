import { EXPERIENCE_CATEGORY_LABEL, type ExperienceEntry } from '@swarmide/shared';

export const EXPERIENCE_PRIORITY_NOTE = '参考优先级：工作区经验仅作历史参考，若与当前任务要求或最新代码事实冲突，以当前事实为准。';
export const DEFAULT_RECALL_LIMIT = 3;
export const MAX_RECALL_LIMIT = 3;

const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const ASCII_RELATIVE_PATH_RE = /(?<![A-Za-z0-9_./:\\~-])(?:\.\/)?([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.*-]*[A-Za-z0-9_*-])+\/?)(?![A-Za-z0-9_/-]|\.[A-Za-z0-9_-])/g;
const UNICODE_RELATIVE_PATH_RE = /(?:^|[\s`'"(（【\[,:：;；，。])(?:\.\/)?([\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.*-]*[\p{L}\p{N}_*-])+\/?)(?=$|[\s`'")）】\],:：;；，。?!？|]|\.(?=$|[\s`'")）】\],:：;；，。?!？|]))/gu;
const ROOT_FILE_RE = /(?<![A-Za-z0-9_./:\\~-])(?:\.\/)?((?:\.?[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:md|mdx|json|ya?ml|toml|ts|tsx|js|jsx|mjs|cjs|mts|cts|py|go|rs|sql|sh|bash|zsh|lock|ini|cfg|conf|env|txt|html|css|scss|vue|svelte|xml|gradle|properties))|(?:Dockerfile|Makefile|LICENSE|CHANGELOG|README))(?![A-Za-z0-9_/-]|\.[A-Za-z0-9_-])/g;
const LIBRARY_FILE_NAMES = /^(?:node|next|nuxt|vue|three|express|react|d3|chart|socket\.io|ember|backbone|deno)\.js$/i;
const PURE_NUMERIC_RATIO_RE = /^\d+(?:\/\d+)+$/;
const ASCII_TOKEN_RE = /[A-Za-z][A-Za-z0-9_-]{2,}/g;
const CJK_SPLIT_RE = /(?:请|帮我|需要|进行|一下|这个|那个|一个|以及|如果|但是|因为|所以|问题|时候|内容|信息|相关|我们|你们|他们|已经|可以|不能|不要|必须|应该|继续|处理|查看|修改|检查|的|了|在|是|把|被|与|和|及|或|并)+/;
const CJK_RUN_RE = /[\u4e00-\u9fff]{3,}/g;

const ASCII_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'have', 'has', 'had', 'are', 'was', 'were',
  'will', 'can', 'not', 'but', 'all', 'any', 'use', 'using', 'used', 'need', 'needs', 'please', 'should',
  'would', 'could', 'make', 'get', 'set', 'add', 'fix', 'update', 'check', 'run', 'test', 'tests', 'src',
  'packages', 'apps', 'dist', 'node', 'com', 'http', 'https', 'true', 'false', 'null', 'undefined',
  'const', 'let', 'var', 'function', 'return', 'import', 'export', 'type', 'interface', 'file', 'files',
]);

export function normalizeRecallPath(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s || s.includes('://')) return null;
  if (s.startsWith('/') || s.startsWith('~') || /^[a-zA-Z]:[\\/]/.test(s)) return null;
  s = s.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '');
  s = s.replace(/(?:\/\*\*|\/\*|\*)+$/, '').replace(/\/+$/, '');
  if (!s) return null;
  if (s.split('/').some((seg) => seg === '..' || seg === '.')) return null;
  return s;
}

export function extractRelativePathsFromText(text: string): string[] {
  if (!text) return [];
  const cleaned = text.replace(URL_RE, ' ');
  const seen = new Set<string>();
  const out: string[] = [];
  const pushNorm = (raw: string) => {
    const norm = normalizeRecallPath(raw);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };
  for (const m of cleaned.matchAll(ASCII_RELATIVE_PATH_RE)) {
    const raw = m[1];
    if (!raw || PURE_NUMERIC_RATIO_RE.test(raw)) continue;
    pushNorm(raw);
  }
  const asciiPaths = [...out];
  for (const m of cleaned.matchAll(UNICODE_RELATIVE_PATH_RE)) {
    const raw = m[1];
    if (!raw || PURE_NUMERIC_RATIO_RE.test(raw)) continue;
    const norm = normalizeRecallPath(raw);
    if (!norm) continue;
    // Skip when CJK prose is glued directly before an already-extracted ASCII path (e.g. `请检查packages/a/b.ts`)
    if (asciiPaths.some((ap) => norm.length > ap.length && norm.endsWith(ap) && norm[norm.length - ap.length - 1] !== '/')) continue;
    pushNorm(norm);
  }
  for (const m of cleaned.matchAll(ROOT_FILE_RE)) {
    const raw = m[1];
    if (!raw || LIBRARY_FILE_NAMES.test(raw)) continue;
    pushNorm(raw);
  }
  return out;
}

export function scorePathOverlap(contextPaths: readonly string[], entryPaths: readonly string[]): number {
  if (contextPaths.length === 0 || entryPaths.length === 0) return 0;
  let best = 0;
  for (const rawCtx of contextPaths) {
    const ctx = normalizeRecallPath(rawCtx);
    if (!ctx) continue;
    const ctxSegs = ctx.split('/');
    for (const rawExp of entryPaths) {
      const exp = normalizeRecallPath(rawExp);
      if (!exp) continue;
      const expSegs = exp.split('/');
      let score = 0;
      if (ctx === exp) {
        score = 100 + expSegs.length * 10;
      } else if (ctx.startsWith(`${exp}/`)) {
        score = 60 + expSegs.length * 10;
      } else if (exp.startsWith(`${ctx}/`)) {
        score = 50 + ctxSegs.length * 10;
      } else {
        let common = 0;
        const minLen = Math.min(ctxSegs.length, expSegs.length);
        while (common < minLen && ctxSegs[common] === expSegs[common]) common++;
        if (common >= 2) score = common * 10;
      }
      if (score > best) best = score;
    }
  }
  return best;
}

export function extractRecallKeywords(text: string, maxKeywords = 16): string[] {
  if (!text) return [];
  const cleaned = text.replace(URL_RE, ' ');
  const seen = new Set<string>();
  const ascii: string[] = [];
  for (const m of cleaned.matchAll(ASCII_TOKEN_RE)) {
    const tok = m[0];
    const lower = tok.toLowerCase();
    if (ASCII_STOP_WORDS.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    ascii.push(tok);
  }
  ascii.sort((a, b) => b.length - a.length);

  const cjk: string[] = [];
  const cjkSeen = new Set<string>();
  const addCjk = (s: string) => {
    if ([...s].length < 3 || cjkSeen.has(s)) return;
    cjkSeen.add(s);
    cjk.push(s);
  };
  for (const chunk of cleaned.split(CJK_SPLIT_RE)) {
    for (const m of chunk.matchAll(CJK_RUN_RE)) {
      const chars = [...m[0]];
      for (let i = 0; i + 3 <= chars.length && cjk.length < maxKeywords; i++) {
        addCjk(chars.slice(i, i + 3).join(''));
      }
    }
  }

  // Interleave ASCII identifiers and CJK trigrams so mixed-language prompts get both
  const out: string[] = [];
  const limit = Math.max(1, maxKeywords);
  for (let i = 0; out.length < limit && (i < ascii.length || i < cjk.length); i++) {
    if (i < ascii.length && out.length < limit) out.push(ascii[i]!);
    if (i < cjk.length && out.length < limit) out.push(cjk[i]!);
  }
  return out;
}

export function formatRecalledExperiences(entries: readonly ExperienceEntry[]): string | null {
  if (entries.length === 0) return null;
  const lines = [
    '【本回合主动召回的工作区经验】',
    EXPERIENCE_PRIORITY_NOTE,
  ];
  for (const e of entries) {
    const scopeLabel = e.scope === 'shared' ? '公共' : '本岗位';
    const catLabel = EXPERIENCE_CATEGORY_LABEL[e.category] ?? e.category;
    const pathSuffix = e.paths.length > 0 ? `（${e.paths.join(', ')}）` : '';
    lines.push(`- [${e.id}] [${scopeLabel}][${catLabel}] ${e.title}${pathSuffix}`);
    const detailLines = e.detail.split(/\r?\n/).map((l) => `  ${l}`);
    lines.push(...detailLines);
  }
  return lines.join('\n');
}
