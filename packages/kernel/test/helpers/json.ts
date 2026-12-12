/** Assertion-side readers for JSON captured in tests (protocol frames, generated settings, tool schemas). */
import { isRecord, type JsonRecord } from '../../src/util/json';

/** Follow `path` through nested JSON objects (string keys) and arrays (number keys); `undefined` once a step is missing. */
export function dig(v: unknown, ...path: (string | number)[]): unknown {
  let cur = v;
  for (const k of path) {
    if (typeof k === 'number' && Array.isArray(cur)) cur = cur.at(k);
    else if (typeof k === 'string' && isRecord(cur)) cur = cur[k];
    else return undefined;
  }
  return cur;
}

/** `v` as a JSON object, failing the test when it is anything else. */
export function expectRecord(v: unknown, what = 'value'): JsonRecord {
  if (!isRecord(v)) throw new Error(`expected ${what} to be a JSON object, got ${JSON.stringify(v)}`);
  return v;
}
