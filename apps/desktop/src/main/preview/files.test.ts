// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PreviewFiles } from './files';

let base: string, proj: string, files: PreviewFiles;
const write = (rel: string, data: string | Buffer = rel) => {
  const file = path.join(base, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
};
const get = (url: string, headers: Record<string, string> = {}, method = 'GET') => files.handle(new Request(url, { headers, method }));
/** Status only: drops the unread body so its file is closed. */
const status = async (url: string) => {
  const res = await get(url);
  await res.body?.cancel();
  return res.status;
};
const open = async (rel: string, root = proj) => {
  const r = await files.open(root, rel);
  if (!r.ok) throw new Error(r.error);
  return r.url;
};

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'preview-files-')));
  proj = path.join(base, 'home/code/proj');
  write('home/code/proj/game/index.html', '<script src="game.js"></script>');
  write('home/code/proj/game/game.js', 'play()');
  write('home/code/proj/clip.mp4', Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256)));
  write('home/outside.html', 'outside');
  files = new PreviewFiles({ home: path.join(base, 'home'), dataDir: path.join(base, 'home/Library/SwarmIDE') });
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

describe('preview file access', () => {
  it('refuses the Codex account homes, whichever file is asked for', async () => {
    const home = 'home/Library/SwarmIDE/codex-accounts/00000000000000ff';
    write(`${home}/index.html`);
    write(`${home}/auth.json`, '{}');
    for (const rel of ['index.html', 'auth.json']) expect((await files.open(path.join(base, home), rel)).ok).toBe(false);
    fs.symlinkSync(path.join(base, home), path.join(proj, 'linked'));
    expect((await files.open(proj, 'linked/index.html')).ok).toBe(false);
  });

  it('serves a page and its sibling resources with the right types, uncached and closed to other origins', async () => {
    const url = await open('game/index.html');
    const page = await get(url);
    expect(page.status).toBe(200);
    await page.body?.cancel();
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const js = await get(new URL('game.js', url).href);
    expect(js.headers.get('content-type')).toContain('text/javascript');
    expect(await js.text()).toBe('play()');
    for (const [name, value] of [
      ['cache-control', 'no-store'],
      ['x-content-type-options', 'nosniff'],
      ['cross-origin-resource-policy', 'same-origin'],
      ['referrer-policy', 'no-referrer'],
    ] as const)
      expect(js.headers.get(name)).toBe(value);
    expect(js.headers.get('access-control-allow-origin')).toBeNull();
    expect((await get(url, {}, 'POST')).status).toBe(405);
  });

  it('resolves root-absolute asset paths of a built site against the opened page folder', async () => {
    write('home/code/proj/dist/index.html');
    write('home/code/proj/dist/assets/app.js', 'built');
    const url = await open('dist/index.html');
    expect(await (await get(new URL('/assets/app.js', url).href)).text()).toBe('built');
    expect(await status(new URL('/assets/none.js', url).href)).toBe(404);
  });

  it('refuses traversal, absolute paths and links that lead outside, for the opened file and for its resources', async () => {
    for (const rel of ['../../outside.html', 'game/../../../outside.html', path.join(base, 'home/outside.html'), 'a\0.html', ''])
      expect(await files.open(proj, rel), rel).toMatchObject({ ok: false });
    fs.symlinkSync(path.join(base, 'home/outside.html'), path.join(proj, 'link.html'));
    fs.symlinkSync(path.join(base, 'home'), path.join(proj, 'game/up'));
    expect(await files.open(proj, 'link.html')).toMatchObject({ ok: false, error: expect.stringContaining('符号链接') });
    const url = await open('game/index.html');
    for (const p of ['/..%2f..%2foutside.html', '/game/up/outside.html', '/link.html', '/%2e%2e%2f%2e%2e%2foutside.html', '/%00', '/%zz'])
      expect(await status(new URL(p, url).href), p).toBeGreaterThanOrEqual(400);
    fs.symlinkSync(path.join(proj, 'game/game.js'), path.join(proj, 'inner.js'));
    expect(await status(new URL('/inner.js', url).href)).toBe(200);
  });

  it('never serves credential files or repository internals, also through a harmless-looking link', async () => {
    const url = await open('game/index.html');
    const names = ['.env', '.env.production.local', 'server.pem', 'id_rsa', '.npmrc', '.aws/config', '.git/config', '.config/gh/hosts.yml'];
    for (const name of names) {
      write(`home/code/proj/${name}`, 'PRIVATE');
      const res = await get(new URL(`/${name}`, url).href);
      expect(res.status, name).toBe(403);
      expect(await res.text()).not.toContain('PRIVATE');
    }
    fs.symlinkSync(path.join(proj, '.env'), path.join(proj, 'data.json'));
    expect(await status(new URL('/data.json', url).href)).toBe(403);
    write('home/code/proj/.env.example', 'KEY=');
    expect(await status(new URL('/.env.example', url).href)).toBe(200);
  });

  it('rejects roots that hold the home folder or app data, and accepts a member worktree inside app data', async () => {
    const data = 'home/Library/SwarmIDE';
    write(`${data}/backups/a.html`);
    write(`${data}/worktrees/p/seat/out.html`);
    for (const root of ['/', base, `${base}/home`, `${base}/home/Library`, `${base}/${data}`, `${base}/${data}/backups`, 'relative'])
      expect(await files.open(root, 'a.html'), root).toMatchObject({ ok: false, error: expect.stringContaining('目录') });
    expect(await open('out.html', path.join(base, data, 'worktrees/p/seat'))).toMatch(/^swarm-preview:\/\/[a-f0-9]{40}\/out\.html$/);
  });

  it('only opens finished artifacts', async () => {
    expect(await files.open(proj, 'game/game.js')).toMatchObject({ ok: false });
    write('home/code/proj/doc.pdf');
    expect(await files.open(proj, 'doc.pdf')).toMatchObject({ ok: false });
    expect((await files.locate(proj, 'doc.pdf')).file).toBe(path.join(proj, 'doc.pdf'));
  });

  it('works only while a preview holds the grant', async () => {
    const [a, b] = [await open('game/index.html'), await open('clip.mp4')];
    files.release(a);
    expect(await status(a)).toBe(200);
    files.release(b);
    expect(await status(a)).toBe(404);
    expect(await status('swarm-preview://0000/game/index.html')).toBe(404);
    const c = await open('game/index.html');
    files.clear();
    expect(await status(c)).toBe(404);
  });
});

describe('media', () => {
  it('answers byte ranges, open ends, suffixes and unsatisfiable requests', async () => {
    const url = (await open('clip.mp4')).split('?')[0]!;
    const all = fs.readFileSync(path.join(proj, 'clip.mp4'));
    const cases: [string, number, number][] = [
      ['bytes=0-99', 0, 99],
      ['bytes=900-', 900, 999],
      ['bytes=-10', 990, 999],
      ['bytes=990-5000', 990, 999],
    ];
    for (const [range, start, end] of cases) {
      const res = await get(url, { range });
      expect(res.status, range).toBe(206);
      expect(res.headers.get('content-range')).toBe(`bytes ${start}-${end}/1000`);
      expect(res.headers.get('content-length')).toBe(String(end - start + 1));
      expect(Buffer.from(await res.arrayBuffer()).equals(all.subarray(start, end + 1))).toBe(true);
    }
    const bad = await get(url, { range: 'bytes=1000-' });
    expect([bad.status, bad.headers.get('content-range')]).toEqual([416, 'bytes */1000']);
    const full = await get(url);
    expect([full.status, full.headers.get('accept-ranges'), full.headers.get('content-type')]).toEqual([200, 'bytes', 'video/mp4']);
    expect((await full.arrayBuffer()).byteLength).toBe(1000);
  });

  it('streams a long file in small chunks and stops once the preview is closed', async () => {
    const size = 5 * 1024 * 1024;
    write('home/code/proj/long.mp4', Buffer.alloc(size, 7));
    const url = (await open('long.mp4')).split('?')[0]!;
    const reader = (await get(url)).body!.getReader();
    expect((await reader.read()).value!.byteLength).toBeLessThan(size / 10);
    await reader.cancel();
    const second = (await get(url)).body!.getReader();
    await second.read();
    files.clear();
    await expect(second.read()).rejects.toThrow('preview closed');
  });

  it('wraps audio and video in a player page that can only load that file', async () => {
    const res = await get(await open('clip.mp4'));
    expect(res.headers.get('content-security-policy')).toMatch(/^default-src 'none'; media-src 'self'/);
    expect(await res.text()).toContain('<video controls');
  });
});
