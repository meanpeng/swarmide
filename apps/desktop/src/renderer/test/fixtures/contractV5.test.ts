import { describe, expect, it } from 'vitest';
import {
  PRESENTATION, TASK_SNAPSHOT_FIELDS, payloadBudgetFor, presentationKeyOf,
} from '@swarmide/shared/v5';
import { fixtureAssignments, fixtureEvents, fixtureSnapshot, fixtureTurnSummaries } from './contractV5';

describe('contract v5 fixtures', () => {
  it('snapshot exposes exactly the whitelisted projection fields', () => {
    expect(Object.keys(fixtureSnapshot).sort()).toEqual([...TASK_SNAPSHOT_FIELDS].sort());
  });

  it('every fixture event is declared in PRESENTATION and stays within its payload budget', () => {
    for (const ev of fixtureEvents) {
      const key = presentationKeyOf(ev.kind, ev.payload);
      if (!key) throw new Error(`Missing presentation for board event ${ev.seq}`);
      expect(PRESENTATION[key], key).toBeDefined();
      expect(new TextEncoder().encode(JSON.stringify(ev.payload)).length, key).toBeLessThanOrEqual(payloadBudgetFor(key));
    }
  });

  it('agent messages never inline steps', () => {
    for (const ev of fixtureEvents) {
      if (ev.kind === 'agent_message') expect(ev.payload).not.toHaveProperty('steps');
    }
  });

  it('assignment-anchored events point at a known assignment and turn summaries at known turns', () => {
    const assignmentIds = new Set(fixtureAssignments.map((a) => a.id));
    const turnIds = new Set(fixtureTurnSummaries.map((t) => t.kernelTurnId));
    for (const ev of fixtureEvents) {
      if (ev.kind === 'user_message' || ev.kind === 'agent_message') continue;
      if (ev.kind === 'gate') continue;
      const anchor = ev.payload.anchor;
      if ('assignment' in anchor) expect(assignmentIds.has(anchor.assignment)).toBe(true);
      if ('turn' in anchor && ev.kind !== 'system') expect(turnIds.has(anchor.turn)).toBe(true);
    }
  });

  it('unobservable file changes are reported as unavailable, never as an empty list', () => {
    for (const summary of fixtureTurnSummaries) {
      if (summary.files.status === 'observed') expect(summary.files.items.length).toBeGreaterThan(0);
      else expect(summary.files.reason).toBeTruthy();
    }
  });
});
