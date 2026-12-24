import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import { isCredentialPath } from '@swarmide/shared';
import { artifactKind, isLiveArtifact, PREVIEW_PLAYER_PARAM, PREVIEW_SCHEME, type PreviewOpenResult } from '../../shared/preview';

const CHUNK_BYTES = 256 * 1024;

const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  cjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  webmanifest: 'application/manifest+json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  xml: 'text/xml; charset=utf-8',
  vtt: 'text/vtt; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  flac: 'audio/flac',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
  gltf: 'model/gltf+json',
  glb: 'model/gltf-binary',
  pdf: 'application/pdf',
};
const mimeOf = (file: string): string => MIME[path.extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream';

const inside = (root: string, target: string): boolean => target === root || target.startsWith(root === path.sep ? root : root + path.sep);
/** Repository and CLI login data the shared credential rule does not name. */
const PRIVATE_DIR = /(^|\/)(\.git|\.config\/(gh|gcloud|op|hub))(\/|$)/i;
const isPrivate = (p: string): boolean => isCredentialPath(p) || PRIVATE_DIR.test(p);

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const NOT_FOUND = '文件不存在，可能已被移动或删除';
const PROTECTED = '该文件受保护（凭证或仓库内部数据），不提供预览';

/** Real path of `rel` under an already-real root. Refuses traversal, links leading outside, and private files under either name. */
async function resolveInside(realRoot: string, rel: string): Promise<string> {
  if (!rel || rel.includes('\0') || path.isAbsolute(rel)) throw new Refused(403, '路径无效');
  const target = path.resolve(realRoot, rel);
  if (!inside(realRoot, target)) throw new Refused(403, '路径越出了授权目录');
  if (isPrivate(target)) throw new Refused(403, PROTECTED);
  let real: string;
  try {
    real = await fsp.realpath(target);
  } catch {
    throw new Refused(404, NOT_FOUND);
  }
  if (!inside(realRoot, real)) throw new Refused(403, '符号链接指向授权目录之外');
  if (isPrivate(real)) throw new Refused(403, PROTECTED);
  return real;
}

/** Opens the resolved file, then checks the path still leads to that same file, so a swapped link cannot win the race. */
async function openInside(realRoot: string, rel: string): Promise<{ handle: FileHandle; stat: Stats; real: string }> {
  const real = await resolveInside(realRoot, rel);
  let handle: FileHandle;
  try {
    handle = await fsp.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new Refused(404, NOT_FOUND);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Refused(404, '目标不是文件');
    const again = await fsp.stat(await resolveInside(realRoot, rel));
    if (again.ino !== stat.ino || again.dev !== stat.dev) throw new Refused(409, '文件在读取时被替换，请刷新');
    return { handle, stat, real };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

/** Byte range asked for by a `Range` header: null to send the whole file, 'invalid' when it cannot be satisfied. */
function parseRange(header: string | null, size: number): { start: number; end: number } | 'invalid' | null {
  const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start >= size || start > end ? 'invalid' : { start, end };
}

const COMMON_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  // The grant token is part of the address: keep it from remote servers, and keep other origins from embedding files.
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
const plain = (status: number, message: string): Response =>
  new Response(message, { status, headers: { ...COMMON_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' } });

function playerPage(file: string): Response {
  const nonce = crypto.randomBytes(16).toString('base64');
  const tag = mimeOf(file).startsWith('audio/') ? 'audio' : 'video';
  const html = `<!doctype html><meta charset="utf-8"><style nonce="${nonce}">
html,body{margin:0;height:100%;background:#161618;color:#e5e5e5;font:13px -apple-system,sans-serif}
body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px}
video{max-width:100%;max-height:100%;min-height:0}audio{width:min(480px,90%)}</style>
<${tag} controls preload="metadata" controlslist="nodownload nofullscreen noremoteplayback" disablepictureinpicture></${tag}><p hidden></p>
<script nonce="${nonce}">
const m=document.querySelector('${tag}'),p=document.querySelector('p');
const fail=(t)=>{p.textContent=t;p.hidden=false};
m.onerror=()=>{m.hidden=true;fail('内置播放器放不了这个文件的编码格式，请点右上角「用默认应用打开」')};
m.onloadedmetadata=()=>{if(m.videoWidth===0&&'${tag}'==='video')fail('只能播放声音，画面的编码格式不受支持，可点右上角「用默认应用打开」')};
m.src=location.pathname;</script>`;
  const csp = `default-src 'none'; media-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'`;
  return new Response(html, { headers: { ...COMMON_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp } });
}

interface Grant {
  root: string;
  refs: number;
  /** Folder of the page opened last: built sites often use root-absolute asset paths meant for that folder. */
  entryDir: string;
}

/**
 * Local files the preview may read. The renderer names a root (project folder or member worktree) and a file in it;
 * the root gets an unguessable host name that works until every preview using it is closed.
 */
export class PreviewFiles {
  private readonly grants = new Map<string, Grant>();
  private readonly secret = crypto.randomBytes(32);

  constructor(private readonly env: { home: string; dataDir: string }) {}

  private async resolveRoot(root: unknown): Promise<string> {
    if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')) throw new Refused(403, '目录无效');
    let real: string;
    try {
      real = await fsp.realpath(root);
    } catch {
      throw new Refused(404, '目录不存在，成员的工作树可能已清理');
    }
    if (!(await fsp.stat(real)).isDirectory()) throw new Refused(403, '目录无效');
    const actual = (p: string) => fsp.realpath(p).catch(() => path.resolve(p));
    const [home, dataDir] = await Promise.all([actual(this.env.home), actual(this.env.dataDir)]);
    // A root holding the whole home folder or the app's own database is never a project.
    const appPrivate = inside(real, dataDir) || (inside(dataDir, real) && !real.startsWith(path.join(dataDir, 'worktrees') + path.sep));
    if (inside(real, home) || appPrivate || isPrivate(real + path.sep)) throw new Refused(403, '该目录范围过大或受保护，不提供预览');
    return real;
  }

  async open(root: unknown, rel: unknown): Promise<PreviewOpenResult> {
    try {
      const { file, realRoot } = await this.locate(root, rel);
      if (!isLiveArtifact(rel as string) || !isLiveArtifact(file)) throw new Refused(403, '该类型不支持成品预览');
      const token = crypto.createHmac('sha256', this.secret).update(realRoot).digest('hex').slice(0, 40);
      const relFile = path.relative(realRoot, path.resolve(realRoot, rel as string));
      const grant = this.grants.get(token) ?? { root: realRoot, refs: 0, entryDir: '' };
      grant.refs++;
      grant.entryDir = path.dirname(relFile);
      this.grants.set(token, grant);
      const pathname = relFile.split(path.sep).map(encodeURIComponent).join('/');
      const player = artifactKind(file) === 'media' ? `?${PREVIEW_PLAYER_PARAM}` : '';
      return { ok: true, url: `${PREVIEW_SCHEME}://${token}/${pathname}${player}` };
    } catch (err) {
      return { ok: false, error: err instanceof Refused ? err.message : '无法读取该文件' };
    }
  }

  /** The real file behind a preview request, limited to finished artifacts (page, media, PDF); a PDF is only handed to its default app. */
  async locate(root: unknown, rel: unknown): Promise<{ file: string; realRoot: string }> {
    if (typeof rel !== 'string') throw new Refused(403, '路径无效');
    const realRoot = await this.resolveRoot(root);
    const { handle, real } = await openInside(realRoot, rel);
    await handle.close();
    if (!artifactKind(rel) || !artifactKind(real)) throw new Refused(403, '该类型不支持成品预览');
    return { file: real, realRoot };
  }

  release(url: unknown): void {
    const token = typeof url === 'string' && URL.canParse(url) ? new URL(url).hostname : '';
    const grant = this.grants.get(token);
    if (grant && --grant.refs <= 0) this.grants.delete(token);
  }

  clear(): void {
    this.grants.clear();
  }

  async handle(request: Request): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD') return plain(405, '只支持读取');
    const url = new URL(request.url);
    const token = url.hostname;
    const grant = this.grants.get(token);
    if (!grant) return plain(404, '预览已关闭，请重新打开文件');
    try {
      let rel: string;
      try {
        rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      } catch {
        throw new Refused(400, '路径无效');
      }
      if (!rel || rel.endsWith('/')) rel += 'index.html';
      const opened = await openInside(grant.root, rel).catch((err: unknown) => {
        if (err instanceof Refused && err.status === 404 && grant.entryDir !== '.')
          return openInside(grant.root, path.join(grant.entryDir, rel)).catch(() => Promise.reject(err));
        throw err;
      });
      return await this.respond(request, url, token, opened);
    } catch (err) {
      return err instanceof Refused ? plain(err.status, err.message) : plain(500, '读取文件失败');
    }
  }

  private async respond(
    request: Request,
    url: URL,
    token: string,
    { handle, stat, real }: { handle: FileHandle; stat: Stats; real: string },
  ): Promise<Response> {
    if (url.searchParams.has(PREVIEW_PLAYER_PARAM) && artifactKind(real) === 'media') {
      await handle.close();
      return playerPage(real);
    }
    const range = parseRange(request.headers.get('range'), stat.size);
    const headers: Record<string, string> = { ...COMMON_HEADERS, 'Content-Type': mimeOf(real), 'Accept-Ranges': 'bytes' };
    if (range === 'invalid') {
      await handle.close();
      return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${stat.size}` } });
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? stat.size - 1;
    headers['Content-Length'] = String(end - start + 1);
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    const status = range ? 206 : 200;
    if (request.method === 'HEAD' || stat.size === 0) {
      await handle.close();
      return new Response(null, { status, headers });
    }
    return new Response(this.stream(handle, token, start, end), { status, headers });
  }

  /** Reads one chunk per pull, so a long video is never held in memory; closing the preview stops it. */
  private stream(handle: FileHandle, token: string, start: number, end: number): ReadableStream<Uint8Array> {
    let offset = start;
    return new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          try {
            if (!this.grants.has(token)) throw new Error('preview closed');
            const chunk = new Uint8Array(Math.min(CHUNK_BYTES, end - offset + 1));
            const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
            if (bytesRead === 0) throw new Error('file truncated');
            offset += bytesRead;
            controller.enqueue(chunk.subarray(0, bytesRead));
            if (offset <= end) return;
            await handle.close();
            controller.close();
          } catch (err) {
            await handle.close().catch(() => undefined);
            controller.error(err);
          }
        },
        cancel: () => handle.close().catch(() => undefined),
      },
      { highWaterMark: 0 },
    );
  }
}
