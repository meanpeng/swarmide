import type { KernelClient } from '@swarmide/shared';
import type { DesktopRuntimeInfo } from '@shared-desktop/desktopApi';
import { MessagePortKernelClient } from './messagePortClient';

export interface ResolvedKernelConnection {
  client: KernelClient | null;
  dispose: (() => void) | null;
  runtimeInfo: DesktopRuntimeInfo;
  error: string | null;
}

const NO_BRIDGE_ERROR =
  '当前在独立浏览器环境中运行，未连接到 Electron 内核通道。请通过 Electron 启动 Tutti 桌面应用。';

export async function createKernelConnection(opts: {
  onEventGap?: (expectedSeq: number, actualSeq: number) => void;
}): Promise<ResolvedKernelConnection> {
  const desktopApi = window.swarmDesktop;
  if (!desktopApi) {
    return {
      client: null,
      dispose: null,
      runtimeInfo: { isElectron: false, kernelReady: false, kernelError: NO_BRIDGE_ERROR, kernelEntryPath: null, appVersion: '0.1.0', platform: 'web' },
      error: NO_BRIDGE_ERROR,
    };
  }

  const runtimeInfo = await desktopApi.getRuntimeInfo();
  if (!runtimeInfo.kernelReady || runtimeInfo.kernelError) {
    return { client: null, dispose: null, runtimeInfo, error: runtimeInfo.kernelError ?? '内核尚未就绪' };
  }

  const portResult = await desktopApi.requestKernelPort();
  if (!portResult.ok) {
    return { client: null, dispose: null, runtimeInfo, error: portResult.error ?? '无法建立与内核的 MessagePort 连接' };
  }

  const client = new MessagePortKernelClient({ desktopApi, onEventGap: opts.onEventGap });
  return { client, dispose: () => client.dispose(), runtimeInfo, error: null };
}
