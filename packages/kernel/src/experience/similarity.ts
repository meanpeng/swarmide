import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AbsPath } from '@swarmide/shared';

export const SIMILAR_TITLE_THRESHOLD = 0.72;

export function normalizeProjectDir(dir: AbsPath): AbsPath {
  const resolved = path.resolve(dir);
  try { return fs.realpathSync.native(resolved); } catch { return resolved; }
}

export function workspaceKeyFor(projectDir: AbsPath): string {
  const norm = normalizeProjectDir(projectDir);
  const hash = crypto.createHash('sha256').update(norm).digest('hex').slice(0, 12);
  const base = path.basename(norm).replace(/[^a-zA-Z0-9\u4e00-\u9fff._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32);
  return base ? `${base}-${hash}` : hash;
}

export function seatMirrorFilename(seatHandle: string): string {
  const nfc = seatHandle.trim().normalize('NFC');
  const cleaned = nfc.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, '_').replace(/^\.+/, '').slice(0, 40);
  const hash = crypto.createHash('sha256').update(nfc).digest('hex').slice(0, 6);
  if (!cleaned || cleaned.toLowerCase() === '_shared' || cleaned.toLowerCase() === 'readme') return `seat-${hash}.md`;
  return `${cleaned}-${hash}.md`;
}

export function normalizeForSimilarity(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').trim();
}

function bigrams(s: string): Set<string> {
  const chars = [...s];
  const out = new Set<string>();
  if (chars.length <= 1) { if (chars[0]) out.add(chars[0]); return out; }
  for (let i = 0; i < chars.length - 1; i++) out.add(chars[i]! + chars[i + 1]!);
  return out;
}

export function titleSimilarity(a: string, b: string): number {
  const na = normalizeForSimilarity(a);
  const nb = normalizeForSimilarity(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const [shorter, longer] = na.length <= nb.length ? [na, nb] : [nb, na];
  if (shorter.length >= 6 && longer.includes(shorter) && shorter.length / longer.length >= 0.72) return 0.85;
  const ba = bigrams(na), bb = bigrams(nb);
  let inter = 0;
  for (const g of ba) if (bb.has(g)) inter++;
  const union = ba.size + bb.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function isSimilarTitle(a: string, b: string, threshold = SIMILAR_TITLE_THRESHOLD): boolean {
  return titleSimilarity(a, b) >= threshold;
}
