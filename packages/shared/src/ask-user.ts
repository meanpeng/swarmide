/**
 * ask_user 结构化提问协议：1~N 个问题（单选/多选/推荐项）与结构化批量回答。
 * 旧版单题 `{ question, options, multiSelect }` 入参与历史 BoardEvent 仍由 `normalizeAskUserQuestions` 归一为 1 题。
 */

export interface AskUserQuestion {
  question: string;
  options: string[];
  multiSelect?: boolean;
  /** 推荐项在 options 中的下标；缺省时按 `(Recommended)`/`（推荐）` 前缀或首项推断（见 recommendedOptionIndex）。 */
  recommendedIndex?: number;
}

export interface AskUserQuestionAnswer {
  questionIndex: number;
  selectedOptions: string[];
  customText?: string;
  skipped?: boolean;
}

export type AskUserResolvedBy = 'user' | 'timeout' | 'lead' | 'cancelled';
export const ASK_USER_RESOLVED_BY: readonly AskUserResolvedBy[] = ['user', 'timeout', 'lead', 'cancelled'];

/** 完全放行下主控提问的默认/允许超时（秒）。 */
export const ASK_USER_DEFAULT_TIMEOUT_SECONDS = 120;
export const ASK_USER_MIN_TIMEOUT_SECONDS = 30;
export const ASK_USER_MAX_TIMEOUT_SECONDS = 600;
export const ASK_USER_MAX_QUESTIONS = 6;

const RECOMMENDED_PREFIX = /^\s*(?:\(\s*recommended\s*\)|（\s*推荐\s*）|\(\s*推荐\s*\)|（\s*recommended\s*）)/i;

export function isRecommendedLabel(option: string): boolean {
  return RECOMMENDED_PREFIX.test(option);
}

/** 超时/默认采纳时的推荐项下标：显式 recommendedIndex → 推荐前缀选项 → 首项 → null（无选项）。 */
export function recommendedOptionIndex(q: Pick<AskUserQuestion, 'options' | 'recommendedIndex'>): number | null {
  const { options, recommendedIndex } = q;
  if (!options.length) return null;
  if (typeof recommendedIndex === 'number' && Number.isInteger(recommendedIndex) && recommendedIndex >= 0 && recommendedIndex < options.length) return recommendedIndex;
  const labelled = options.findIndex(isRecommendedLabel);
  return labelled >= 0 ? labelled : 0;
}

/** 为每题生成默认答案；无选项的题标记 skipped。 */
export function defaultAskUserAnswers(questions: readonly AskUserQuestion[]): AskUserQuestionAnswer[] {
  return questions.map((q, questionIndex) => {
    const idx = recommendedOptionIndex(q);
    return idx === null ? { questionIndex, selectedOptions: [], skipped: true } : { questionIndex, selectedOptions: [q.options[idx]!] };
  });
}

const isStr = (v: unknown): v is string => typeof v === 'string';

function cleanOptions(raw: unknown): string[] {
  return Array.isArray(raw) ? [...new Set(raw.filter(isStr).map((o) => o.trim()).filter(Boolean))] : [];
}

/**
 * `recommendedIndex` 指向调用方传入的原始 options 数组；选项去重后下标会漂移，
 * 因此按原数组取出推荐项文本，再映射为归一后 options 的下标。无效或指向空项时返回 null。
 */
export function mapRecommendedIndex(rawOptions: unknown, rawIndex: unknown, options: readonly string[]): number | null {
  if (!Array.isArray(rawOptions) || typeof rawIndex !== 'number' || !Number.isInteger(rawIndex) || rawIndex < 0 || rawIndex >= rawOptions.length) return null;
  const picked = rawOptions[rawIndex];
  if (!isStr(picked) || !picked.trim()) return null;
  const mapped = options.indexOf(picked.trim());
  return mapped >= 0 ? mapped : null;
}

/**
 * 宽松归一：优先取 `questions`，否则把顶层 `{ question, options, multiSelect }` 视为 1 题。
 * 无法得到任何有效问题时返回空数组。
 */
export function normalizeAskUserQuestions(raw: { questions?: unknown; question?: unknown; options?: unknown; multiSelect?: unknown }): AskUserQuestion[] {
  const out: AskUserQuestion[] = [];
  if (Array.isArray(raw.questions)) {
    for (const item of raw.questions) {
      if (!item || typeof item !== 'object') continue;
      const q = item as Record<string, unknown>;
      if (!isStr(q.question) || !q.question.trim()) continue;
      const options = cleanOptions(q.options);
      const ri = mapRecommendedIndex(q.options, q.recommendedIndex, options);
      out.push({
        question: q.question.trim(),
        options,
        ...(q.multiSelect === true ? { multiSelect: true } : {}),
        ...(ri !== null ? { recommendedIndex: ri } : {}),
      });
    }
    if (out.length) return out;
  }
  if (isStr(raw.question) && raw.question.trim()) {
    return [{ question: raw.question.trim(), options: cleanOptions(raw.options), ...(raw.multiSelect === true ? { multiSelect: true } : {}) }];
  }
  return [];
}

/** 汇总标题：单题取题干，多题取首题加题数。 */
export function askUserTitle(questions: readonly AskUserQuestion[]): string {
  const first = questions[0]?.question ?? '';
  return questions.length > 1 ? `${first}（等 ${questions.length} 个问题）` : first;
}

export function parseAskUserAnswers(raw: unknown): AskUserQuestionAnswer[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: AskUserQuestionAnswer[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const a = item as Record<string, unknown>;
    if (typeof a.questionIndex !== 'number' || !Number.isInteger(a.questionIndex) || a.questionIndex < 0) continue;
    const customText = isStr(a.customText) && a.customText.trim() ? a.customText.trim() : undefined;
    out.push({
      questionIndex: a.questionIndex,
      selectedOptions: Array.isArray(a.selectedOptions) ? a.selectedOptions.filter(isStr) : [],
      ...(customText !== undefined ? { customText } : {}),
      ...(a.skipped === true ? { skipped: true } : {}),
    });
  }
  return out;
}

/** 单题答案的可读文本。 */
export function formatAskUserAnswer(a: AskUserQuestionAnswer | undefined): string {
  if (!a || a.skipped) return '（已跳过）';
  const picked = a.selectedOptions.join('、');
  if (picked && a.customText) return `${picked}（补充：${a.customText}）`;
  return picked || a.customText || '（已跳过）';
}
