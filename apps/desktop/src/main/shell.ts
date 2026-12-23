import type { ContextMenuParams, MenuItemConstructorOptions, Rectangle } from 'electron';
import fs from 'node:fs';

export function createActivity(power: Pick<Electron.PowerSaveBlocker, 'start' | 'stop'>, badge: (text: string) => void) {
  let blocker: number | undefined;
  let running = 0;
  function report(active: unknown, todo: unknown) {
    if (typeof active !== 'number' || typeof todo !== 'number' || ![active, todo].every((n) => Number.isSafeInteger(n) && n >= 0)) return;
    running = active;
    if (active && blocker === undefined) blocker = power.start('prevent-app-suspension');
    if (!active && blocker !== undefined) {
      power.stop(blocker);
      blocker = undefined;
    }
    badge(todo ? String(todo) : '');
  }
  let pending: AbortController | undefined;
  function requestQuit(shutdown: boolean, confirm: (count: number, signal: AbortSignal) => Promise<boolean>, proceed: () => void) {
    if (shutdown || !running) {
      pending?.abort();
      pending = undefined;
      proceed();
      return;
    }
    if (pending) return;
    const controller = (pending = new AbortController());
    void confirm(running, controller.signal)
      .catch(() => false)
      .then((accepted) => {
        if (controller.signal.aborted) return;
        pending = undefined;
        if (accepted) proceed();
      });
  }
  return {
    requestQuit,
    report,
    reset: () => report(0, 0),
  };
}

export function claimInstance(application: Pick<Electron.App, 'requestSingleInstanceLock' | 'on' | 'quit'>, focus: () => void) {
  if (!application.requestSingleInstanceLock()) {
    application.quit();
    return false;
  }
  application.on('second-instance', focus);
  return true;
}

export function contextItems(
  p: Pick<ContextMenuParams, 'isEditable' | 'selectionText' | 'mediaType' | 'editFlags'>,
  copyImage: () => void,
) {
  const items: MenuItemConstructorOptions[] = [];
  const f = p.editFlags;
  if (p.isEditable)
    items.push(
      { role: 'undo', label: '撤销', enabled: f.canUndo },
      { role: 'redo', label: '重做', enabled: f.canRedo },
      { type: 'separator' },
      { role: 'cut', label: '剪切', enabled: f.canCut },
      { role: 'copy', label: '复制', enabled: f.canCopy },
      { role: 'paste', label: '粘贴', enabled: f.canPaste },
      { role: 'selectAll', label: '全选' },
    );
  else if (p.selectionText) items.push({ role: 'copy', label: '复制' });
  if (p.mediaType === 'image') items.push({ label: '复制图片', click: copyImage });
  return items;
}

export function restoreWindow(file: string, areas: Rectangle[]) {
  let bounds = { ...areas[0]!, width: 1380, height: 860 };
  let maximized = false;
  let centered = true;
  try {
    const v: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (v && typeof v === 'object' && 'x' in v && 'y' in v && 'width' in v && 'height' in v && 'maximized' in v) {
      const { x, y, width, height } = v;
      if (
        typeof x === 'number' &&
        typeof y === 'number' &&
        typeof width === 'number' &&
        typeof height === 'number' &&
        [x, y, width, height].every(Number.isSafeInteger) &&
        width > 0 &&
        height > 0 &&
        typeof v.maximized === 'boolean'
      ) {
        bounds = { x, y, width, height };
        maximized = v.maximized;
        centered = false;
      }
    }
  } catch {
    /* first launch or damaged file */
  }
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  const area = areas.find((a) => cx >= a.x && cx < a.x + a.width && cy >= a.y && cy < a.y + a.height) ?? areas[0]!;
  const minWidth = Math.min(area.width, 1040),
    minHeight = Math.min(area.height, 680);
  const width = Math.min(area.width, Math.max(minWidth, bounds.width)),
    height = Math.min(area.height, Math.max(minHeight, bounds.height));
  const fit = (start: number, space: number, pos: number) =>
    centered ? start + Math.floor(space / 2) : Math.max(start, Math.min(start + space, pos));
  return {
    options: {
      width,
      height,
      minWidth,
      minHeight,
      x: fit(area.x, area.width - width, bounds.x),
      y: fit(area.y, area.height - height, bounds.y),
    },
    maximized,
  };
}

export function trackWindow(win: Electron.BrowserWindow, file: string) {
  let timer: ReturnType<typeof setTimeout>;
  function save() {
    clearTimeout(timer);
    if (win.isDestroyed() || win.isFullScreen() || win.isMinimized()) return;
    try {
      fs.writeFileSync(file, JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized() }));
    } catch {
      /* a read-only profile must still allow quitting */
    }
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(save, 300);
  }
  win.on('move', schedule).on('resize', schedule).on('maximize', schedule).on('unmaximize', schedule).on('close', save);
}
