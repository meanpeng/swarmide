import { useEffect } from 'react';
import { useSwarmActions, useSwarmStoreState } from '../store/SwarmContext';
import { toProjectRelative } from '../lib/fileTree';
import { registerInAppFileOpener } from '../lib/localFileOpener';

/** 把「在内置文件面板打开」注册为本地文件链接的默认动作：仅当路径位于当前任务项目目录内。 */
export function InAppFileOpener() {
  const { requestOpenFile } = useSwarmActions();
  const getState = useSwarmStoreState();
  useEffect(
    () =>
      registerInAppFileOpener(({ path, line }) => {
        const st = getState();
        const rel = toProjectRelative(st.snapshot?.task.projectDir, path);
        if (!st.activeTaskId || !rel) return false;
        requestOpenFile({ path: rel, abs: path, line });
        return true;
      }),
    [getState, requestOpenFile],
  );
  return null;
}
