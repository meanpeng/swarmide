import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { DraftAttachment, RpcFrame } from '@swarmide/shared';
import type { DesktopNotificationClick, DesktopRuntimeInfo, SwarmDesktopApi } from '../shared/desktopApi';
import type { PreviewBlockedEvent } from '../shared/preview';
import { isTrustedPreloadLocation } from '../shared/originTrust';

const trusted = isTrustedPreloadLocation(window.location, Boolean(process.isMainFrame), process.env.VITE_DEV_SERVER_URL ?? null);

const safeClose = (port: MessagePort | null) => {
  try {
    port?.close();
  } catch {
    /* ignore */
  }
};

if (trusted) {
  let activePort: MessagePort | null = null;
  let activePortToken = 0;
  const portWaiters = new Map<number, () => void>();
  const frameListeners = new Set<(frame: RpcFrame) => void>();
  const statusListeners = new Set<(info: DesktopRuntimeInfo) => void>();
  const notificationClickListeners = new Set<(target: DesktopNotificationClick) => void>();
  const queuedOutboundFrames: RpcFrame[] = [];

  ipcRenderer.on('swarmide:kernel-port', (event, meta?: { portToken?: number } | null) => {
    const [port] = event.ports;
    if (!port) return;
    const token = typeof meta?.portToken === 'number' ? meta.portToken : activePortToken + 1;
    if (token < activePortToken) {
      safeClose(port);
      return;
    }
    safeClose(activePort);
    activePort = port;
    activePortToken = token;
    activePort.onmessage = (msgEvent) => {
      const frame = msgEvent.data as RpcFrame;
      for (const listener of frameListeners) listener(frame);
    };
    activePort.start();
    while (queuedOutboundFrames.length > 0) {
      const next = queuedOutboundFrames.shift();
      if (next) activePort.postMessage(next);
    }
    for (const [waitToken, resolve] of [...portWaiters.entries()]) {
      if (waitToken <= token) {
        portWaiters.delete(waitToken);
        resolve();
      }
    }
  });

  ipcRenderer.on('swarmide:kernel-status', (_event, info: DesktopRuntimeInfo) => {
    for (const listener of statusListeners) listener(info);
  });

  ipcRenderer.on('swarmide:notification-click', (_event, target: DesktopNotificationClick) => {
    for (const listener of notificationClickListeners) listener(target);
  });

  const api: SwarmDesktopApi = {
    reportActivity: (running, todo) => ipcRenderer.invoke('desktop:activity', running, todo),
    openLogs: () => ipcRenderer.invoke('desktop:openLogs'),
    imageAction: (action, data) => ipcRenderer.invoke('desktop:image', action, data),
    getRuntimeInfo: () => ipcRenderer.invoke('desktop:getRuntimeInfo'),
    retryKernel: () => ipcRenderer.invoke('desktop:retryKernel'),
    requestKernelPort: async () => {
      safeClose(activePort);
      activePort = null;
      queuedOutboundFrames.length = 0;

      const res = (await ipcRenderer.invoke('desktop:requestKernelPort')) as { ok: boolean; error?: string; portToken?: number };
      if (!res?.ok) return res ?? { ok: false, error: '无法请求内核连接通道' };

      const expectedToken = typeof res.portToken === 'number' ? res.portToken : null;
      if (expectedToken !== null && (!activePort || activePortToken < expectedToken)) {
        const landed = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => {
            portWaiters.delete(expectedToken);
            resolve(Boolean(activePort && activePortToken >= expectedToken));
          }, 5000);
          portWaiters.set(expectedToken, () => {
            clearTimeout(timer);
            resolve(true);
          });
        });
        if (!landed) return { ok: false, error: '等待内核 MessagePort 通道就绪超时' };
      }
      return { ok: true };
    },
    sendKernelFrame: (frame) => (activePort ? activePort.postMessage(frame) : void queuedOutboundFrames.push(frame)),
    onKernelFrame: (listener) => {
      frameListeners.add(listener);
      return () => {
        frameListeners.delete(listener);
      };
    },
    onKernelStatus: (listener) => {
      statusListeners.add(listener);
      return () => {
        statusListeners.delete(listener);
      };
    },
    onNotificationClick: (listener) => {
      notificationClickListeners.add(listener);
      return () => {
        notificationClickListeners.delete(listener);
      };
    },
    consumePendingNotificationClick: () => ipcRenderer.invoke('desktop:consumePendingNotificationClick'),
    selectDirectory: (defaultPath) => ipcRenderer.invoke('desktop:selectDirectory', defaultPath),
    openInFinder: (targetPath) => ipcRenderer.invoke('desktop:openInFinder', targetPath),
    openInTerminal: (targetPath) => ipcRenderer.invoke('desktop:openInTerminal', targetPath),
    revealInFolder: (targetPath) => ipcRenderer.invoke('desktop:revealInFolder', targetPath),
    openFileAt: (filePath, line) => ipcRenderer.invoke('desktop:openFileAt', filePath, line),
    notify: (opts) => ipcRenderer.invoke('desktop:notify', opts),
    pickFiles: (opts): Promise<DraftAttachment[]> => ipcRenderer.invoke('desktop:pickFiles', opts),
    saveClipboardText: (text) => ipcRenderer.invoke('desktop:saveClipboardText', text),
    saveClipboardImage: (opts): Promise<DraftAttachment | null> => ipcRenderer.invoke('desktop:saveClipboardImage', opts),
    readImageDataUrl: (filePath): Promise<string | null> => ipcRenderer.invoke('desktop:readImageDataUrl', filePath),
    previewOpen: (root, file) => ipcRenderer.invoke('desktop:previewOpen', root, file),
    previewRelease: (url) => ipcRenderer.invoke('desktop:previewRelease', url),
    previewOpenDefault: (root, file) => ipcRenderer.invoke('desktop:previewOpenDefault', root, file),
    onPreviewBlocked: (listener) => {
      const forward = (_event: unknown, blocked: PreviewBlockedEvent) => listener(blocked);
      ipcRenderer.on('swarmide:preview-blocked', forward);
      return () => {
        ipcRenderer.off('swarmide:preview-blocked', forward);
      };
    },
    setThemeSource: (source) => ipcRenderer.invoke('desktop:setThemeSource', source),
    getPathForFile: (file) => {
      try {
        return webUtils.getPathForFile(file) || null;
      } catch {
        return null;
      }
    },
  };

  contextBridge.exposeInMainWorld('swarmDesktop', api);
}
