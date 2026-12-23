export function transferFiles(data: DataTransfer) {
  const files = Array.from(data.files ?? []);
  if (!files.length) {
    for (const item of Array.from(data.items ?? [])) {
      const file = item.kind === 'file' && item.getAsFile();
      if (file) files.push(file);
    }
  }
  return files.map((file) => {
    try {
      return { file, path: window.swarmDesktop?.getPathForFile?.(file) || null };
    } catch {
      return { file, path: null };
    }
  });
}

// Office applications often include a rendered bitmap alongside the text.
export function clipboardContent(data: DataTransfer) {
  const files = transferFiles(data);
  const text = data.getData?.('text/plain') ?? '';
  const fileNames = files.map(({ file }) => file.name).join('\n');
  if (
    files.length &&
    (files.every(({ path }) => path) ||
      !text.trim() ||
      text.trim().replace(/\r\n?/g, '\n') === fileNames ||
      files.some(({ file, path }) => !file.type.startsWith('image/') || (path && text.trim() === path)))
  )
    return { files, text: '' };
  if (text) return { files: [], text };
  const html = data.getData?.('text/html');
  if (!html) return { files, text: '' };
  const body = new DOMParser().parseFromString(html, 'text/html').body;
  body.querySelectorAll('script,style,template').forEach((el) => el.remove());
  body.querySelectorAll('br').forEach((el) => el.replaceWith('\n'));
  body.querySelectorAll('a[href]').forEach((el) => {
    const href = el.getAttribute('href');
    if (href && href !== el.textContent) el.append(' (' + href + ')');
  });
  body.querySelectorAll('li').forEach((el) => el.prepend('- '));
  body.querySelectorAll('td:not(:last-child),th:not(:last-child)').forEach((el) => el.append('\t'));
  body.querySelectorAll('li,tr,p,div').forEach((el) => el.append('\n'));
  return { files: [], text: (body.textContent ?? '').replace(/\n$/, '') };
}
