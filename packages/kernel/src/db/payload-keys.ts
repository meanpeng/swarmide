import type { PresentationKey } from '@swarmide/shared';

/**
 * Typed bridge between board SQL and the shared payload contract. Repo queries never spell a payload tag as a SQL
 * literal: they bind the `(kind, type)` pair of a `PresentationKey`, so renaming or removing a payload type in
 * `@swarmide/shared` fails to compile here instead of silently matching nothing.
 */

type TagOf<K> = K extends `${string}:${infer T}` ? T : never;
type KindOf<K> = K extends `${infer Kind}:${string}` ? Kind : never;

/** Every payload `type` tag the shared presentation contract declares, across event kinds. */
export type PayloadTypeTag = TagOf<PresentationKey>;
/** Presentation keys that name a payload tag (`kind:type`), as opposed to kind-only keys such as `review_request`. */
export type TaggedPresentationKey = Extract<PresentationKey, `${string}:${string}`>;

/** SQL expression for a board event's payload tag; compare it only with bound `PayloadTypeTag` values. */
export const PAYLOAD_TYPE = "json_extract(payload_json, '$.type')";

/** The `(kind, payload type)` pair stored for a declared event, in bind order for `kind = ? AND ${PAYLOAD_TYPE} = ?`. */
export function eventKey<K extends TaggedPresentationKey>(key: K): readonly [kind: KindOf<K>, type: TagOf<K>] {
  const at = key.indexOf(':');
  return [key.slice(0, at) as KindOf<K>, key.slice(at + 1) as TagOf<K>];
}
