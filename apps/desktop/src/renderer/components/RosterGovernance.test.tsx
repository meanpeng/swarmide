import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { parseGatePayload } from '@swarmide/shared';
import { bootStandardApp, makeCharter, makeStaffingRow, openRightPanel } from '../test/componentTestHelpers';
import { expandActionDock } from './actionDockTestUtils';
import { SWARM_TOOL_LABELS, isEventBackedSwarmStep } from './timeline/toolMeta';

beforeEach(() => {
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('ephemeral members', () => {
  it('marks ephemeral rows in the staffing card and ephemeral seats in the member list with 临时, permanent ones stay plain', async () => {
    const { h, seed, user } = await bootStandardApp({ withoutPendingItems: true });
    const seq = await h.proposeStaffing(seed.taskUiId, '临时侦察一下', [
      makeStaffingRow('侦察', { ephemeral: true, access: 'read', charter: makeCharter('只读摸底') }),
    ]);
    await expandActionDock();
    const card = await screen.findByTestId(`staffing-card-${seq}`);
    expect(within(within(card).getByTestId('staffing-row-0')).getByTestId('ephemeral-tag')).toHaveTextContent('临时');

    fireEvent.click(within(card).getByRole('button', { name: /批准开工/ }));
    await waitFor(() => expect(h.store.tasks.seatByHandle(seed.taskUiId, '侦察')?.ephemeral).toBe(true));
    const scoutId = h.store.tasks.seatByHandle(seed.taskUiId, '侦察')!.id;
    await openRightPanel(user);
    const rowOf = async (id: string) => (await screen.findByTestId(`seat-status-${id}`)).closest('div.group') as HTMLElement;
    expect(within(await rowOf(scoutId)).getByTestId('ephemeral-tag')).toHaveTextContent('临时');
    expect(within(await rowOf(seed.designerId)).queryByTestId('ephemeral-tag')).not.toBeInTheDocument();
    expect(h.store.tasks.seatByHandle(seed.taskUiId, '前端设计师')?.ephemeral).toBeFalsy();
  });
});

describe('brainstorm UI removal', () => {
  it('has no brainstorm tool labels, gate parsing or source references left in the desktop renderer', () => {
    expect(Object.keys(SWARM_TOOL_LABELS).some((k) => k.includes('brainstorm'))).toBe(false);
    expect(SWARM_TOOL_LABELS.revise_roster).toBeUndefined();
    expect(isEventBackedSwarmStep({ kind: 'tool', name: 'mcp__swarm__revise_roster', status: 'completed' })).toBe(false);
    expect(parseGatePayload({ type: 'brainstorm', status: 'ready', topic: 'x', proposals: [] })).toBeNull();

    const root = path.resolve(__dirname, '..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (/\.(tsx?|css)$/.test(ent.name) && p !== __filename && /brainstorm|脑暴|头脑风暴/i.test(fs.readFileSync(p, 'utf8')))
          offenders.push(path.relative(root, p));
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
