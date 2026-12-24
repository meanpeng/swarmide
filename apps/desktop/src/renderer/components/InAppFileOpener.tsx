import { useEffect } from 'react';
import { useSwarmActions, useSwarmStoreState } from '../store/SwarmContext';
import { registerInAppFileOpener } from '../lib/localFileOpener';
import { registerInAppPreview } from '../lib/webLinkOpener';
import { locateInRoots, workspaceRoots } from '../lib/workspaceRoots';

/** 注册应用内打开方式：本地文件位于项目目录或成员工作树时进「文件」标签，本机网址进「预览」标签。 */
export function InAppFileOpener() {
  const { requestOpenFile, requestPreview } = useSwarmActions();
  const getState = useSwarmStoreState();
  useEffect(
    () =>
      registerInAppFileOpener(({ path, line }) => {
        const st = getState();
        const found = st.activeTaskId ? locateInRoots(workspaceRoots(st.snapshot), path) : null;
        if (!found) return false;
        requestOpenFile({ root: found.root, path: found.rel, abs: path, line });
        return true;
      }),
    [getState, requestOpenFile],
  );
  useEffect(
    () =>
      registerInAppPreview((url) => {
        if (!getState().activeTaskId) return false;
        requestPreview(url);
        return true;
      }),
    [getState, requestPreview],
  );
  return null;
}
