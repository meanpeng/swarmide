import { z } from 'zod';
import { KernelError } from '../errors';

type JsonRecord = Record<string, unknown>;

const isRecord = (v: unknown): v is JsonRecord => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * Normalize Zod v4 `z.toJSONSchema()` output into compact, MCP-friendly JSON Schema:
 * - Strip `$schema`
 * - Strip default JS safe-integer bounds (`MIN_SAFE_INTEGER` / `MAX_SAFE_INTEGER`)
 * - Collapse `{ anyOf: [{ type: T, ... }, { type: 'null' }] }` into `{ type: [T, 'null'], ... }`
 * - Strip noisy `additionalProperties` on nested schemas and `{}` emitted by loose objects
 */
function normalizeJsonSchema(raw: unknown, isRoot = true): JsonRecord {
  const out = cleanNode(raw, isRoot);
  return isRecord(out) ? out : { type: 'object', properties: {} };
}

function cleanNode(node: unknown, isRoot: boolean): unknown {
  if (Array.isArray(node)) return node.map((item) => cleanNode(item, false));
  if (!isRecord(node)) return node;

  const out: JsonRecord = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === '$schema') continue;
    if (k === 'minimum' && v === Number.MIN_SAFE_INTEGER) continue;
    if (k === 'maximum' && v === Number.MAX_SAFE_INTEGER) continue;
    if (k === 'additionalProperties') {
      if (isRecord(v) && Object.keys(v).length === 0) continue;
      if (!isRoot && v === false) continue;
    }
    if (k === 'properties' && isRecord(v)) {
      const props: JsonRecord = {};
      for (const [pk, pv] of Object.entries(v)) props[pk] = cleanNode(pv, false);
      out.properties = props;
      continue;
    }
    out[k] = cleanNode(v, false);
  }

  // Collapse nullable `anyOf: [base, { type: 'null' }]` into compact `type: [T, 'null']`.
  if (Array.isArray(out.anyOf) && out.anyOf.length === 2) {
    const [a, b] = out.anyOf;
    const isNullBranch = (x: unknown) => isRecord(x) && x.type === 'null' && Object.keys(x).length === 1;
    const base = isNullBranch(a) ? b : isNullBranch(b) ? a : null;
    if (isRecord(base) && typeof base.type === 'string') {
      const merged: JsonRecord = { ...base, type: [base.type, 'null'] };
      for (const [k, v] of Object.entries(out)) {
        if (k !== 'anyOf') merged[k] = v;
      }
      return merged;
    }
  }

  return out;
}

export function zodToMcpInputSchema(schema: z.ZodType): JsonRecord {
  return normalizeJsonSchema(z.toJSONSchema(schema), true);
}

interface ZodDefLike {
  type?: string;
  innerType?: { _zod?: { def?: ZodDefLike } };
  element?: { _zod?: { def?: ZodDefLike } };
  in?: { _zod?: { def?: ZodDefLike } };
  shape?: Record<string, { _zod?: { def?: ZodDefLike } }>;
}

function defOf(schema: unknown): ZodDefLike | undefined {
  return (schema as { _zod?: { def?: ZodDefLike } } | null)?._zod?.def;
}

function isNullableSchema(schema: unknown): boolean {
  let cur = defOf(schema);
  while (cur) {
    if (cur.type === 'nullable') return true;
    if (cur.type === 'optional' || cur.type === 'default') cur = defOf(cur.innerType);
    else if (cur.type === 'pipe') cur = defOf(cur.in);
    else return false;
  }
  return false;
}

function unwrapOptional(schema: unknown): { optional: boolean; inner: unknown } {
  let cur: unknown = schema;
  let optional = false;
  for (;;) {
    const d = defOf(cur);
    if (!d) return { optional, inner: cur };
    if (d.type === 'optional' || d.type === 'default') {
      optional = true;
      cur = d.innerType;
    } else if (d.type === 'nullable') {
      cur = d.innerType;
    } else if (d.type === 'pipe') {
      cur = d.in;
    } else {
      return { optional, inner: cur };
    }
  }
}

/**
 * Preprocess raw model tool arguments before Zod validation:
 * models frequently pass `null` for omitted optional fields; convert `null` -> `undefined`
 * on optional non-nullable properties recursively without touching explicitly nullable fields.
 */
function stripNullOptionalsForSchema(schema: unknown, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  const { inner } = unwrapOptional(schema);
  const d = defOf(inner);
  if (!d) return value;

  if (d.type === 'object' && d.shape && isRecord(value)) {
    let changed = false;
    const out: JsonRecord = {};
    for (const [k, v] of Object.entries(value)) {
      const propSchema = d.shape[k];
      if (!propSchema) {
        out[k] = v;
        continue;
      }
      if (v === null) {
        const { optional } = unwrapOptional(propSchema);
        if (optional && !isNullableSchema(propSchema)) {
          changed = true;
          continue;
        }
        out[k] = null;
        continue;
      }
      const next = stripNullOptionalsForSchema(propSchema, v);
      if (next !== v) changed = true;
      out[k] = next;
    }
    return changed ? out : value;
  }

  if (d.type === 'array' && d.element && Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = stripNullOptionalsForSchema(d.element, item);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }

  return value;
}

export function formatZodValidationError(error: z.ZodError, context?: string): string {
  const parts: string[] = [];
  for (const issue of error.issues) {
    const pathStr = issue.path.length ? issue.path.join('.') : '';
    const msg = issue.message;
    // Custom Chinese or domain-specific messages are already self-explanatory.
    const isCustom = /[^\x00-\x7f]/.test(msg);
    const formatted = isCustom ? msg : pathStr ? `${pathStr}: ${msg}` : msg;
    if (!parts.includes(formatted)) parts.push(formatted);
    if (parts.length >= 3) break;
  }
  const detail = parts.join('；') || '参数校验失败';
  return context && !parts.some((p) => /[^\x00-\x7f]/.test(p)) ? `${context}: ${detail}` : detail;
}

function unknownArgs(schema: Record<string, unknown>, args: Record<string, unknown>) {
  return Object.keys(args).filter((k) => k !== 'taskId' && k !== 'callerSeatId' && !Object.hasOwn(schema.properties ?? {}, k));
}

/**
 * The fix for a rejected call: argument names the tool does not know (a renamed or misspelled field reads as
 * "received undefined" otherwise) and the tool's top-level signature, `?` marking optional fields.
 */
export function describeToolArgs(inputSchema: Record<string, unknown>, rawArgs: Record<string, unknown>): string {
  const props = (inputSchema.properties ?? {}) as Record<string, { type?: unknown }>;
  const required = new Set(Array.isArray(inputSchema.required) ? inputSchema.required.map(String) : []);
  const names = Object.keys(props);
  if (names.length === 0) return '';
  const unknown = unknownArgs(inputSchema, rawArgs);
  const typeOf = (p: { type?: unknown }) => (Array.isArray(p.type) ? p.type.join('|') : typeof p.type === 'string' ? p.type : 'object');
  const sig = names.map((n) => `${n}${required.has(n) ? '' : '?'}: ${typeOf(props[n] ?? {})}`).join(', ');
  return [unknown.length ? `未识别的参数：${unknown.join('、')}` : null, `参数签名：{ ${sig} }`].filter(Boolean).join('；');
}

export function parseMcpArgs<T>(
  schema: z.ZodType<T>,
  rawArgs: Record<string, unknown>,
  toolName: string,
  nullStripSchema: z.ZodType = schema,
  inputSchema?: Record<string, unknown>,
): T {
  const cleaned = stripNullOptionalsForSchema(nullStripSchema, rawArgs);
  const res = schema.safeParse(cleaned);
  if (!res.success) {
    const hint = inputSchema ? describeToolArgs(inputSchema, rawArgs) : '';
    throw new KernelError('bad_request', `${formatZodValidationError(res.error, toolName)}${hint ? `。${hint}` : ''}`);
  }
  // Zod strips unknown keys even when that changes the meaning of a valid call.
  if (inputSchema && unknownArgs(inputSchema, rawArgs).length) {
    throw new KernelError('bad_request', `${toolName}: ${describeToolArgs(inputSchema, rawArgs) || '此工具不接受参数'}`);
  }
  return res.data;
}
