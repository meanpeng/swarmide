import type { Seat, TurnStep } from '@swarmide/shared';

export const MAX_STEP_INPUT_BYTES = 4096;
export const MAX_STEP_OUTPUT_BYTES = 4096;
const MAX_STEP_ERROR_BYTES = 2048;

const PRESERVED_META_KEYS = [
  'path',
  'Path',
  'file_path',
  'filePath',
  'TargetFile',
  'AbsolutePath',
  'SearchPath',
  'DirectoryPath',
  'command',
  'CommandLine',
  'cmd',
  'cwd',
  'Cwd',
  'url',
  'Url',
  'query',
  'Query',
  'pattern',
  'Pattern',
  'toolSummary',
  'name',
  'action',
  'Action',
  'mode',
  'to',
  'seatHandle',
  'assignmentId',
  'script',
] as const;

const MAX_META_VALUE_BYTES = 256;

const utf8Bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

/** Slice a string to at most `maxBytes` UTF-8 bytes without splitting a surrogate pair. */
function sliceUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (utf8Bytes(text) <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    end = i + step;
    i = end;
  }
  return text.slice(0, end);
}

function safeStringify(value: unknown): string {
  try {
    const s = JSON.stringify(value);
    return typeof s === 'string' ? s : String(value);
  } catch {
    return String(value);
  }
}

function extractPreservedMeta(input: unknown): Record<string, string | number | boolean> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const src = input as Record<string, unknown>;
  const meta: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const key of PRESERVED_META_KEYS) {
    if (!(key in src)) continue;
    const v = src[key];
    if (typeof v === 'string') {
      meta[key] = utf8Bytes(v) > MAX_META_VALUE_BYTES ? `${sliceUtf8(v, MAX_META_VALUE_BYTES - 3)}...` : v;
      count++;
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      meta[key] = v;
      count++;
    }
  }
  return count > 0 ? meta : undefined;
}

interface TruncatedToolInput {
  truncated: true;
  originalBytes: number;
  meta?: Record<string, string | number | boolean>;
  preview: string;
}

/**
 * Bound a tool step's `input` payload so its JSON serialization fits within `maxBytes` UTF-8 bytes.
 * Small inputs pass through unchanged; oversized inputs preserve key metadata (paths, commands, etc.),
 * a recognizable preview, and `{ truncated: true, originalBytes }`.
 */
export function capToolInput(input: unknown, maxBytes: number = MAX_STEP_INPUT_BYTES): unknown {
  if (input === undefined) return undefined;
  const serialized = safeStringify(input);
  const originalBytes = utf8Bytes(serialized);
  if (originalBytes <= maxBytes) return input;

  const meta = extractPreservedMeta(input);
  const rawPreviewSource = typeof input === 'string' ? input : serialized;

  const build = (previewBytes: number, includeMeta: boolean): TruncatedToolInput => ({
    truncated: true,
    originalBytes,
    ...(includeMeta && meta ? { meta } : {}),
    preview: sliceUtf8(rawPreviewSource, previewBytes),
  });

  // Compute shell overhead and shrink preview budget until serialized JSON <= maxBytes
  let includeMeta = Boolean(meta);
  let emptyBytes = utf8Bytes(JSON.stringify(build(0, includeMeta)));
  if (emptyBytes > maxBytes) {
    includeMeta = false;
    emptyBytes = utf8Bytes(JSON.stringify(build(0, false)));
  }

  let budget = Math.max(0, maxBytes - emptyBytes);
  let out = build(budget, includeMeta);
  while (budget > 0 && utf8Bytes(JSON.stringify(out)) > maxBytes) {
    const excess = utf8Bytes(JSON.stringify(out)) - maxBytes;
    budget = Math.max(0, budget - Math.max(excess, Math.ceil(budget / 8)));
    out = build(budget, includeMeta);
  }
  return out;
}

/**
 * Bound a tool step's `output` (or `error`) text to at most `maxBytes` UTF-8 bytes.
 * Preserves a readable prefix and appends a structured `{ truncated: true, originalBytes }` marker.
 */
export function capToolText(text: string | undefined, maxBytes: number = MAX_STEP_OUTPUT_BYTES): string | undefined {
  if (text === undefined) return undefined;
  const originalBytes = utf8Bytes(text);
  if (originalBytes <= maxBytes) return text;

  const marker = `\n… ${JSON.stringify({ truncated: true, originalBytes })}`;
  const markerBytes = utf8Bytes(marker);
  if (markerBytes >= maxBytes) return sliceUtf8(marker, maxBytes);
  return `${sliceUtf8(text, maxBytes - markerBytes)}${marker}`;
}

/** Sanitize TurnStep[] before persisting into `board_events.payload_json`. */
export function sanitizeStepsForStorage(steps: readonly TurnStep[]): TurnStep[] {
  return steps.map((step) => {
    if (step.kind !== 'tool') return step;
    const input = step.input !== undefined ? capToolInput(step.input, MAX_STEP_INPUT_BYTES) : undefined;
    const output = step.output !== undefined ? capToolText(step.output, MAX_STEP_OUTPUT_BYTES) : undefined;
    const error = step.error !== undefined ? capToolText(step.error, MAX_STEP_ERROR_BYTES) : undefined;
    return {
      ...step,
      ...(input !== undefined ? { input } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(error !== undefined ? { error } : {}),
    };
  });
}

const EXPERIENCE_HINT_REDACTED = '[经验整理清单受成员作用域保护，已隐藏]';
const EXPERIENCE_RECORDED_REDACTED = '[成员私有经验记录受成员作用域保护，已隐藏]';
const EXPERIENCE_RECALLED_REDACTED = '[成员经验召回记录受成员作用域保护，已隐藏]';
const BOARD_READ_TRUNCATED_REDACTED = '[其他成员的 board_read 输出已截断且受成员作用域保护，已隐藏]';
const EXPERIENCE_HINT_RE = /experienceHint|\[exp_/;

export interface ExperienceRedactionOpts {
  caller?: Pick<Seat, 'id' | 'role' | 'memberId'>;
  strictBoardRead?: boolean;
}

function redactNestedBoardEvent(
  obj: Record<string, unknown>,
  caller?: Pick<Seat, 'id' | 'role' | 'memberId'>,
): Record<string, unknown> | null {
  if (caller?.role === 'lead') return null;
  const payload =
    obj.payload && typeof obj.payload === 'object' && !Array.isArray(obj.payload) ? (obj.payload as Record<string, unknown>) : null;
  const target = payload ?? obj;
  if (target.type === 'experience_recorded' && target.scope === 'seat') {
    const allowed = caller?.memberId != null && target.memberId === caller.memberId;
    if (allowed) return null;
    return payload
      ? {
          ...(obj.seq !== undefined ? { seq: obj.seq } : {}),
          kind: 'system',
          body: EXPERIENCE_RECORDED_REDACTED,
          payload: { type: 'experience_recorded', redacted: true },
        }
      : { type: 'experience_recorded', redacted: true };
  }
  if (target.type === 'experience_recalled') {
    const isTargetSeat = caller !== undefined && typeof target.seatId === 'string' && target.seatId === caller.id;
    if (isTargetSeat) return null;
    const rawEntries = Array.isArray(target.entries) ? target.entries : [];
    const visible = rawEntries.filter(
      (item) => Boolean(item && typeof item === 'object') && (item as { scope?: unknown }).scope === 'shared',
    );
    if (!visible.length) {
      return payload
        ? {
            ...(obj.seq !== undefined ? { seq: obj.seq } : {}),
            kind: 'system',
            body: EXPERIENCE_RECALLED_REDACTED,
            payload: { type: 'experience_recalled', redacted: true },
          }
        : { type: 'experience_recalled', redacted: true };
    }
    if (visible.length === rawEntries.length) return null;
    const titles = visible.map((item) => `「${String((item as { title?: unknown }).title ?? '')}」`).join('、');
    const nextPayload = { ...target, entries: visible };
    return payload
      ? {
          ...obj,
          body: `已为 @${typeof target.seatHandle === 'string' ? target.seatHandle : ''} 主动召回 ${visible.length} 条工作区经验：${titles}`,
          payload: nextPayload,
        }
      : nextPayload;
  }
  return null;
}

export function redactExperienceHintOutput(val: unknown, opts: ExperienceRedactionOpts = {}): unknown {
  const { caller, strictBoardRead = false } = opts;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val) as unknown;
      const redacted = redactExperienceHintOutput(parsed, { caller, strictBoardRead });
      return redacted !== parsed ? JSON.stringify(redacted) : val;
    } catch {
      if (strictBoardRead) return BOARD_READ_TRUNCATED_REDACTED;
      return EXPERIENCE_HINT_RE.test(val) ? EXPERIENCE_HINT_REDACTED : val;
    }
  }
  if (Array.isArray(val)) {
    let changed = false;
    const next = val.map((item) => {
      const r = redactExperienceHintOutput(item, { caller, strictBoardRead: false });
      if (r !== item) changed = true;
      return r;
    });
    return changed ? next : val;
  }
  if (!val || typeof val !== 'object') return val;
  const obj = val as Record<string, unknown>;
  if (obj.kind === 'tool' && typeof obj.name === 'string') {
    const lower = obj.name.toLowerCase();
    if (lower.includes('experience_')) {
      return { ...obj, title: obj.name, input: undefined, output: '[经验详情受成员作用域保护，已隐藏]' };
    }
    if (lower.includes('board_read') && obj.output !== undefined) {
      const r = redactExperienceHintOutput(obj.output, { caller, strictBoardRead: true });
      return r !== obj.output ? { ...obj, output: r } : obj;
    }
  }
  const boardRedacted = redactNestedBoardEvent(obj, caller);
  if (boardRedacted !== null) return boardRedacted;
  if (obj.type === 'text' && typeof obj.text === 'string' && strictBoardRead) {
    const r = redactExperienceHintOutput(obj.text, { caller, strictBoardRead: true });
    return r !== obj.text ? { ...obj, text: r } : obj;
  }
  let changed = false;
  const next: Record<string, unknown> = { ...obj };
  for (const [k, v] of Object.entries(obj)) {
    const childStrict = strictBoardRead && k === 'content';
    const r =
      k === 'experienceHint' && v !== undefined
        ? EXPERIENCE_HINT_REDACTED
        : childStrict && Array.isArray(v)
          ? v.map((item) => redactExperienceHintOutput(item, { caller, strictBoardRead: true }))
          : redactExperienceHintOutput(v, { caller, strictBoardRead: false });
    const diff = childStrict && Array.isArray(v) && Array.isArray(r) ? r.some((x, idx) => x !== v[idx]) : r !== v;
    if (diff) {
      next[k] = r;
      changed = true;
    }
  }
  return changed ? next : val;
}
