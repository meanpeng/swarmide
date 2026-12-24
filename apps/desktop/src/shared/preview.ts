/** Names, types and URL rules of the in-app preview, shared by the main process and the renderer. */

/** In-memory session of every preview guest; never the app's own session. */
export const PREVIEW_PARTITION = 'swarm-preview';
/** Serves granted local files. Registered on the preview session only, so no other page or process can load it. */
export const PREVIEW_SCHEME = 'swarm-preview';
/** Query flag that asks for the built-in player page around an audio or video file. */
export const PREVIEW_PLAYER_PARAM = 'swarm-player';

export type PreviewOpenResult = { ok: true; url: string } | { ok: false; error: string };

/** Something the guest tried that the main process refused. */
export interface PreviewBlockedEvent {
  guestId: number;
  kind: 'popup' | 'external-page' | 'download' | 'protocol';
  url: string;
}

type ArtifactKind = 'page' | 'media' | 'pdf';
const ARTIFACT_EXTENSIONS: Record<ArtifactKind, readonly string[]> = {
  page: ['html', 'htm', 'svg'],
  media: ['mp4', 'm4v', 'webm', 'mov', 'ogv', 'mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'flac'],
  pdf: ['pdf'],
};

/** Kind of finished file, or null for what is only shown as text or a still image. */
export function artifactKind(filePath: string): ArtifactKind | null {
  const ext = /\.([a-z0-9]+)$/i.exec(filePath)?.[1]?.toLowerCase();
  if (!ext) return null;
  return (Object.keys(ARTIFACT_EXTENSIONS) as ArtifactKind[]).find((k) => ARTIFACT_EXTENSIONS[k].includes(ext)) ?? null;
}

/** Shown in the preview guest. Chromium's PDF viewer needs plugins and internal pages the guest does not get. */
export const isLiveArtifact = (filePath: string): boolean => ['page', 'media'].includes(artifactKind(filePath) ?? '');

function parseWebUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** http(s) address of a server on this machine. */
export function isLoopbackUrl(raw: string): boolean {
  const host = parseWebUrl(raw)?.hostname;
  if (!host) return false;
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || host === '0.0.0.0' || /^127(?:\.\d+){3}$/.test(host);
}

/** What the user typed in the address bar as a loadable http(s) URL, or null. Bare local hosts get http, others https. */
export function normalizeAddress(input: string): string | null {
  const text = input.trim();
  if (!text || /\s/.test(text)) return null;
  let url: URL | null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) url = parseWebUrl(text);
  else url = isLoopbackUrl(`http://${text}`) ? parseWebUrl(`http://${text}`) : parseWebUrl(`https://${text}`);
  if (!url) return null;
  // Dev servers print the bind-all address; browsers only reach it through loopback.
  if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1';
  return url.href;
}
