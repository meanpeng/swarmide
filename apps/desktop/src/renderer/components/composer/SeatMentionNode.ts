import { Node, mergeAttributes, type Editor } from '@tiptap/react';
import type { ComposerRoute, EngineCapabilities, FollowUpMode, ModelRef, Seat, SeatId, TaskSnapshot } from '@swarmide/shared';
import { resolveBackendFollowUpCapability } from '../ModelPicker';

export const SeatMentionNode = Node.create({
  name: 'mention',
  group: 'inline',
  inline: true,
  selectable: true,
  atom: true,
  addAttributes: () => ({ id: { default: null }, label: { default: null }, invalid: { default: false } }),
  parseHTML: () => [{ tag: 'span[data-type="seat-mention"]' }],
  renderHTML: ({ node, HTMLAttributes }) => [
    'span',
    mergeAttributes(HTMLAttributes, {
      'data-type': 'seat-mention',
      'data-seat-id': node.attrs.id,
      'data-invalid': node.attrs.invalid ? 'true' : 'false',
      class: 'swarm-mention-pill',
    }),
    `@${String(node.attrs.label ?? '')}`,
  ],
  renderText: ({ node }) => `@${String(node.attrs.label ?? '')}`,
});

export interface TriggerState {
  open: boolean;
  query: string;
  from: number;
  to: number;
}
export const CLOSED_TRIGGER: TriggerState = { open: false, query: '', from: 0, to: 0 };
export const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp)$/i;

export function readFileAsBase64(file: File): Promise<{ base64: string; dataUrl: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result ?? '');
      const idx = dataUrl.indexOf(',');
      resolve({ dataUrl, base64: idx >= 0 ? dataUrl.slice(idx + 1) : '' });
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

export function resolveTargetSeatForRoute(
  snapshot: Pick<TaskSnapshot, 'task' | 'seats'> | null,
  route: ComposerRoute | null,
  fallback: Seat | null,
): Seat | null {
  if (!snapshot) return fallback;
  if (route && (route.mode === 'direct' || route.mode === 'focus')) return snapshot.seats.find((s) => s.id === route.seatId) ?? fallback;
  return snapshot.seats.find((s) => s.id === snapshot.task.leadSeatId) ?? fallback;
}

export function resolveComposerFollowUp(
  targetSeat: Seat | null,
  effectiveModel: ModelRef,
  capabilities: EngineCapabilities[],
  followUpOverride: { seatId: SeatId; mode: FollowUpMode } | null,
) {
  const targetModel = targetSeat ? targetSeat.model : effectiveModel;
  const targetFollowUpCap = resolveBackendFollowUpCapability(targetModel.backend, capabilities);
  const supportsNativeSteer = targetFollowUpCap.supportsNativeSteer;
  const targetIsRunning = targetSeat?.runtime === 'running';
  const activeSeatOverride = followUpOverride && targetSeat && followUpOverride.seatId === targetSeat.id ? followUpOverride.mode : null;
  const effectiveFollowUpMode: FollowUpMode = supportsNativeSteer ? (activeSeatOverride ?? 'steer') : 'queue';
  return {
    targetModel,
    targetFollowUpCap,
    supportsNativeSteer,
    targetIsRunning,
    effectiveFollowUpMode,
    requestedFollowUpMode: targetIsRunning ? effectiveFollowUpMode : undefined,
  };
}

export function markInvalidMentionsInEditor(ed: Editor | null, invalidSeatIds: Set<string>): void {
  if (!ed || ed.isDestroyed) return;
  const tr = ed.state.tr;
  let changed = false;
  ed.state.doc.descendants((node, pos) => {
    if (node.type.name === 'mention') {
      const isInvalid = invalidSeatIds.has(String(node.attrs.id ?? ''));
      if (Boolean(node.attrs.invalid) !== isInvalid) {
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, invalid: isInvalid });
        changed = true;
      }
    }
  });
  if (changed) {
    tr.setMeta('swarm:markInvalid', true);
    ed.view.dispatch(tr);
  }
}

export function remapInheritedMentionsInEditor(ed: Editor | null, inheritedIds: Partial<Record<SeatId, SeatId>>): boolean {
  if (!ed || ed.isDestroyed || Object.keys(inheritedIds).length === 0) return false;
  const tr = ed.state.tr;
  ed.state.doc.descendants((node, pos) => {
    const id = node.type.name === 'mention' && inheritedIds[node.attrs.id as SeatId];
    if (id) tr.setNodeMarkup(pos, undefined, { ...node.attrs, id });
  });
  if (tr.docChanged) {
    ed.view.dispatch(tr.setMeta('swarm:markInvalid', true));
    return true;
  }
  return false;
}
