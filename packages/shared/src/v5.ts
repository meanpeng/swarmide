/**
 * @swarmide/shared/v5 — contract v5 skeleton (docs/proposals/2026-12-ui-contract-v5.md).
 * Exported on a separate entry while kernel (stage 2) and desktop (stage 4) migrate, so the v4 names
 * in the root entry keep compiling. When both have switched, this becomes the root export and the
 * superseded v4 definitions are deleted — no compatibility layer remains.
 */
export * from './board/common';
export * from './board/system';
export * from './board/collab';
export * from './board/gates';
export * from './board/events';
export * from './views/turn';
export * from './views/assignment';
export * from './views/attention';
export * from './views/task';
export * from './presentation';
