/**
 * Keeps the renderer on the design tokens in styles.css, so pages cannot drift into one-off colours and sizes.
 * Text tiers: text-foreground · text-foreground-secondary · text-muted-foreground · text-faint-foreground.
 * Tones: bg-{tone}-subtle · border-{tone}-line · text-{tone}-subtle-foreground (tone = success|warning|destructive|info).
 * Panels: bg-surface (quiet) · bg-muted · bg-accent (hover) · bg-sidebar-selected (selected).
 * Font sizes: text-2xs · text-xs · text-ui · text-sm · text-base (larger only for page titles).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
/** Media and terminal surfaces draw on their own fixed dark backgrounds. */
const EXEMPT = new Set(['components/ImageViewer.tsx', 'components/TerminalDrawer.tsx']);
/** The only opacity modifiers with a fixed meaning: focus rings, solid-button hover, scrims and frosted bars. */
const ALLOWED_OPACITY = new Set([
  'ring-ring/60', 'border-ring/70',
  'bg-primary/90', 'bg-secondary/80', 'bg-destructive/90', 'bg-info/90',
  'bg-foreground/10', 'bg-foreground/20', 'bg-foreground/25',
  'bg-background/85', 'bg-background/95', 'bg-popover/95',
]);
const PALETTE = 'slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black';
const CHECKS: Array<{ name: string; find: (line: string) => string[] }> = [
  { name: 'hard-coded colour', find: (l) => l.match(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b(?![\w-])|\brgba?\(/g) ?? [] },
  { name: 'arbitrary font size', find: (l) => l.match(/\btext-\[[\d.]+(px|rem|em)\]/g) ?? [] },
  { name: 'raw palette colour', find: (l) => l.match(new RegExp(`\\b(text|bg|border|ring|fill|stroke|from|to|via)-(${PALETTE})(-\\d{2,3})?\\b`, 'g')) ?? [] },
  {
    name: 'opacity outside the token set',
    find: (l) => (l.match(/\b(?:text|bg|border|ring)-[a-z-]+\/\d+\b/g) ?? []).filter((u) => !ALLOWED_OPACITY.has(u)),
  },
];

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) return d.name === 'test' ? [] : sources(full);
    return /\.tsx$/.test(d.name) && !/\.test\.tsx$/.test(d.name) ? [full] : [];
  });
}

describe('design tokens', () => {
  it('renderer components use the shared type scale and colour tokens only', () => {
    const problems: string[] = [];
    for (const file of sources(ROOT)) {
      const rel = path.relative(ROOT, file);
      if (EXEMPT.has(rel)) continue;
      fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        for (const check of CHECKS) for (const hit of check.find(line)) problems.push(`${rel}:${i + 1} ${check.name}: ${hit}`);
      });
    }
    expect(problems).toEqual([]);
  });
});
