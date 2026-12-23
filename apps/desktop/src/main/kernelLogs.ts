import fs from 'node:fs';
import path from 'node:path';

const MAX_LINE_CHARS = 4096;
const MAX_BUFFER_CHARS = 16384;
const TRUNCATED_SUFFIX = ' ...[truncated]';

const PRIVATE_KEY_INLINE_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PRIVATE_KEY_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PRIVATE_KEY_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;

const URL_CREDENTIALS_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@?#]+):([^/\s@?#]*)@/gi;

const ALL_SENSITIVE_KEYS =
  'api_key|apikey|api-key|access_token|refresh_token|id_token|auth_token|token|client_secret|secret|password|passwd|set-cookie|cookie|authorization|x-api-key';
const UNQUOTED_KV_KEYS =
  'api_key|apikey|api-key|access_token|refresh_token|id_token|auth_token|token|client_secret|secret|password|passwd|x-api-key';

const ESCAPED_JSON_KV_RE = new RegExp(
  `(\\\\["'](?:${ALL_SENSITIVE_KEYS})\\\\["']\\s*:\\s*\\\\["'])(?:\\\\\\\\.|[^"\\\\])+?(\\\\["'])`,
  'gi',
);
const DOUBLE_QUOTED_KV_RE = new RegExp(`((?:["']|\\b)(?:${ALL_SENSITIVE_KEYS})["']?\\s*[:=]\\s*")((?:\\\\.|[^"\\\\])+)(")`, 'gi');
const SINGLE_QUOTED_KV_RE = new RegExp(`((?:["']|\\b)(?:${ALL_SENSITIVE_KEYS})["']?\\s*[:=]\\s*')((?:\\\\.|[^'\\\\])+)(')`, 'gi');
const COOKIE_HEADER_RE = /(^|[\s,{])((?:set-cookie|cookie)\s*[:=]\s*)([^\r\n]+)/gi;
const AUTH_HEADER_RE = /(^|[\s,{])(authorization\s*[:=]\s*(?:(?:Bearer|Basic|Token)\s+)?)([^\s"',;}{)\]]+)/gi;
const UNQUOTED_KV_RE = new RegExp(`(\\b(?:${UNQUOTED_KV_KEYS})\\s*[:=]\\s*)([^\\s"',;&}{)\\]]+)`, 'gi');

const BEARER_RE = /\b(Bearer\s+)[^\s"',;}{)\]]+/gi;
const BASIC_RE = /\b(Basic\s+)(?:[A-Za-z0-9+/]{4,}={1,2}|[A-Za-z0-9+/]{8,})\b/gi;
const KNOWN_TOKEN_RE =
  /\b(?:sk-(?:ant-)?[A-Za-z0-9_-]{10,}|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{16,}|eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,})\b/g;

function redactLine(line: string): string {
  return line
    .replace(PRIVATE_KEY_INLINE_RE, '[REDACTED]')
    .replace(URL_CREDENTIALS_RE, '$1[REDACTED]@')
    .replace(ESCAPED_JSON_KV_RE, '$1[REDACTED]$2')
    .replace(DOUBLE_QUOTED_KV_RE, '$1[REDACTED]$3')
    .replace(SINGLE_QUOTED_KV_RE, '$1[REDACTED]$3')
    .replace(COOKIE_HEADER_RE, '$1$2[REDACTED]')
    .replace(AUTH_HEADER_RE, '$1$2[REDACTED]')
    .replace(UNQUOTED_KV_RE, '$1[REDACTED]')
    .replace(BEARER_RE, '$1[REDACTED]')
    .replace(BASIC_RE, '$1[REDACTED]')
    .replace(KNOWN_TOKEN_RE, '[REDACTED]');
}

export function captureLogs(dir: string, stream: NodeJS.ReadableStream, channel: 'stdout' | 'stderr', limit = 1024 * 1024) {
  const file = path.join(dir, 'kernel.log');
  let inPrivateKey = false;

  function append(raw: string, overflowed: boolean) {
    const clean = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    let text = clean;

    if (inPrivateKey) {
      const endMatch = PRIVATE_KEY_END_RE.exec(text);
      if (!endMatch) return;
      inPrivateKey = false;
      const tail = text.slice(endMatch.index + endMatch[0].length);
      if (!tail.trim()) return;
      text = tail;
    }

    text = text.replace(PRIVATE_KEY_INLINE_RE, '[REDACTED]');
    const beginMatch = PRIVATE_KEY_BEGIN_RE.exec(text);
    if (beginMatch) {
      inPrivateKey = true;
      text = text.slice(0, beginMatch.index) + '[REDACTED]';
    }

    let sanitized = redactLine(text);
    if (sanitized.length > MAX_LINE_CHARS || overflowed) {
      sanitized = sanitized.slice(0, MAX_LINE_CHARS) + TRUNCATED_SUFFIX;
    }

    const record = new Date().toISOString() + ' ' + channel + ' ' + sanitized + '\n';
    try {
      fs.mkdirSync(dir, { recursive: true });
      if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) + Buffer.byteLength(record) > limit) {
        for (let i = 3; i > 0; i--) {
          const from = i === 1 ? file : file + '.' + (i - 1);
          if (fs.existsSync(from)) fs.renameSync(from, file + '.' + i);
        }
      }
      fs.appendFileSync(file, record, { mode: 0o600 });
    } catch {
      /* diagnostics must not take down the shell */
    }
  }

  let buffer = '';
  let overflowed = false;
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    const parts = chunk.split('\n');
    for (const [i, part] of parts.entries()) {
      if (buffer.length < MAX_BUFFER_CHARS) {
        const room = MAX_BUFFER_CHARS - buffer.length;
        if (part.length > room) {
          buffer += part.slice(0, room);
          overflowed = true;
        } else {
          buffer += part;
        }
      } else if (part.length > 0) {
        overflowed = true;
      }
      if (i < parts.length - 1) {
        if (buffer || overflowed) append(buffer, overflowed);
        buffer = '';
        overflowed = false;
      }
    }
  });
  stream.on('end', () => {
    if (buffer || overflowed) append(buffer, overflowed);
  });
}
