import { render, waitFor } from '@testing-library/react';
import type { BackendModelList, EngineSessionId, SeatId, TaskId } from '@swarmide/shared';
import { expect, it } from 'vitest';
import { createKernelTestHarness, withRpcOverrides, wrapKernelClient } from '../test/kernelTestHarness';
import { SwarmProvider, useSwarmSelector } from './SwarmContext';

it('updates the startup Antigravity catalog when the first real session is ready', async () => {
  const harness = createKernelTestHarness();
  const preview: BackendModelList = {
    backend: 'antigravity',
    fetchedAt: 1,
    error: null,
    models: [{ modelId: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', efforts: ['medium'], isDefault: false }],
  };
  const catalog: BackendModelList = {
    ...preview,
    fetchedAt: 2,
    models: [...preview.models, { modelId: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['high'], isDefault: true }],
  };
  let current = preview;
  const { client, emit } = wrapKernelClient(
    withRpcOverrides(harness.client, {
      'models/list': (result, params) => (params.backend === 'antigravity' ? [current] : result),
    }),
  );

  let observed: BackendModelList | undefined;
  function Probe() {
    observed = useSwarmSelector((s) => s.modelLists.find((l) => l.backend === 'antigravity'));
    return null;
  }

  const { unmount } = render(
    <SwarmProvider injectedClient={client}>
      <Probe />
    </SwarmProvider>,
  );
  try {
    await waitFor(() => expect(observed).toEqual(preview));
    current = catalog;
    emit('engine/event', {
      taskId: 'task-test' as TaskId,
      seatId: 'seat-test' as SeatId,
      event: {
        type: 'session_ready',
        backend: 'antigravity',
        sessionId: 'session-test' as EngineSessionId,
        turnId: null,
        nativeId: 'native-test',
        at: 2,
        modelId: 'gemini-4-hydrogen',
        tools: null,
        mcpServers: null,
      },
    });
    await waitFor(() => expect(observed).toEqual(catalog));
  } finally {
    unmount();
    await harness.dispose();
  }
});
