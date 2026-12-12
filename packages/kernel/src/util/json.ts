/**
 * Narrowing helpers for unvalidated JSON read from external protocol frames (CLI stdout, JSON-RPC params).
 * A missing or malformed container reads as empty, so field access stays total and every leaf is `unknown`
 * until the caller checks it.
 */
export type JsonRecord = Record<string, unknown>;

export const isRecord = (v: unknown): v is JsonRecord => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `v` when it is a plain object, otherwise an empty record. */
export const asRecord = (v: unknown): JsonRecord => (isRecord(v) ? v : {});

/** `v` when it is an array, otherwise an empty array. */
export const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** `v` when it is a string, otherwise `null`. */
export const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);
