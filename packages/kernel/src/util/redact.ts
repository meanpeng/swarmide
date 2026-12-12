/**
 * Offline secret redaction & <private> tag stripping for local experience storage.
 * Zero external dependencies; prevents accidental credential leakage without falsely redacting placeholders or CJK prose.
 */

const PLACEHOLDER_RES: readonly RegExp[] = [
  /^\[REDACTED(?::[^\]]*)?\]$/i,
  /^<[^<>\s]+>$/,
  /^(?:\$\{[^}]+\}|\$[A-Z_][A-Z0-9_]*|\{\{[^}]+\}\}|%[A-Z_][A-Z0-9_]*%)$/,
  /^[*•xX._-]{3,}$/,
  /^([A-Za-z0-9*•._-])\1{5,}$/,
  /^(?:your|example|sample|dummy|fake|placeholder|changeme|change[-_]me|replace[-_]me|insert|put[-_]your)[-_]/i,
  /^(?:true|false|null|none|nil|undefined|empty|todo|tbd|redacted|example|sample|dummy|fake|placeholder|changeme|change[-_]?me|replace[-_]?me|secret|token|password|passwd|api[-_]?key|key|value|xxx|xxxx|n\/a|na|yes|no|ok|on|off|enabled|disabled|required|optional|missing|expired|invalid|valid)$/i,
];
const COUNT_OR_SIZE_RE = /^\d+(?:\.\d+)?[kmg]?$/i;
const TOKEN_COUNT_HEAD_RE =
  /(?:^|[^A-Za-z0-9_])(?:(?:max|min|input|output|window|context|prompt|completion|total|used)[_-])?token\s*[:：]\s*$/i;
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

function isPlaceholderValue(raw: string): boolean {
  const val = raw.trim();
  return !val || PLACEHOLDER_RES.some((re) => re.test(val));
}

// Match `<private...>` / `</private...>` with tag-name boundary and quote-aware attribute scanning.
const PRIVATE_TAG_RE = /<(\/?)private(?=[\s>/]|$)(?:(?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;

/** Strip `<private>...</private>` blocks (including nested/unclosed tags) and replace with `[REDACTED]`. */
export function stripPrivate(text: string): string {
  if (!text || !text.toLowerCase().includes('<private')) return text;
  let out = '',
    cursor = 0,
    depth = 0;
  for (const m of text.matchAll(PRIVATE_TAG_RE)) {
    const idx = m.index ?? 0,
      raw = m[0],
      isClose = m[1] === '/',
      selfClosing = !isClose && raw.endsWith('/>');
    if (!isClose) {
      if (depth === 0) {
        out += text.slice(cursor, idx);
        if (selfClosing) {
          out += '[REDACTED]';
          cursor = idx + raw.length;
          continue;
        }
      }
      if (!selfClosing) depth++;
    } else if (depth > 0 && --depth === 0) {
      out += '[REDACTED]';
      cursor = idx + raw.length;
    }
  }
  return out + (depth > 0 ? '[REDACTED]' : text.slice(cursor));
}

const PRIVATE_KEY_CLOSED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PRIVATE_KEY_UNCLOSED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g;
const URL_CRED_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@:?#]+):([^\s/@?#]+)@/gi;
const BEARER_RE = /\b(Bearer[ \t]+)([^\s'"`]+)/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const AWS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;

const PROVIDER_TOKEN_RULES: ReadonlyArray<[RegExp, (m: string) => number, string]> = [
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, () => 3, '[REDACTED:API_KEY]'],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, () => 4, '[REDACTED:GOOGLE_API_KEY]'],
  [
    /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g,
    (m) => (m.startsWith('github_pat_') ? 11 : 4),
    '[REDACTED:GITHUB_TOKEN]',
  ],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, () => 5, '[REDACTED:SLACK_TOKEN]'],
];

const CRED_ASSIGN_RE =
  /(["']?\b(?:[A-Za-z0-9_]*[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|pwd|token|secret)\b["']?\s*[:=：]\s*)(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'|`([^`\r\n]*)`|([^\s,;'"`）)》」】，。；：]+))/gi;

function splitTrailingPunct(token: string): { core: string; trail: string } {
  const m = token.match(/^([\s\S]*?)([,;.!?)}\]}）】，。；：]*)$/);
  if (!m) return { core: token, trail: '' };
  let [, core, trail] = m as unknown as [string, string, string];
  while (
    (trail.startsWith('}') && ((core.startsWith('${') && !core.endsWith('}')) || (core.startsWith('{{') && !core.endsWith('}}')))) ||
    (trail.startsWith(']') && core.startsWith('[') && !core.endsWith(']'))
  ) {
    core += trail[0]!;
    trail = trail.slice(1);
  }
  return { core, trail };
}

/** Redact private keys, URL credentials, Bearer tokens, JWTs, provider tokens and credential assignments while preserving placeholders. */
export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text
    .replace(PRIVATE_KEY_CLOSED_RE, '[REDACTED:PRIVATE_KEY]')
    .replace(PRIVATE_KEY_UNCLOSED_RE, '[REDACTED:PRIVATE_KEY]')
    .replace(URL_CRED_RE, (full, scheme: string, _user: string, pass: string) =>
      isPlaceholderValue(pass) ? full : `${scheme}[REDACTED:URL_CREDENTIALS]@`,
    )
    .replace(BEARER_RE, (full, prefix: string, rawToken: string) => {
      const { core, trail } = splitTrailingPunct(rawToken);
      return !core || core.length < 8 || isPlaceholderValue(core) ? full : `${prefix}[REDACTED:BEARER_TOKEN]${trail}`;
    })
    .replace(JWT_RE, '[REDACTED:JWT]');

  for (const [re, prefixLen, label] of PROVIDER_TOKEN_RULES) {
    out = out.replace(re, (m) => (isPlaceholderValue(m) || isPlaceholderValue(m.slice(prefixLen(m))) ? m : label));
  }
  return out
    .replace(AWS_KEY_RE, '[REDACTED:AWS_KEY]')
    .replace(CRED_ASSIGN_RE, (full, head: string, dq?: string, sq?: string, bq?: string, uq?: string) => {
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : bq !== undefined ? '`' : '';
      const rawVal = (dq ?? sq ?? bq ?? uq ?? '').trim();
      const { core, trail } = quote ? { core: rawVal, trail: '' } : splitTrailingPunct(rawVal);
      if (!core || core.length < 4) return full;
      if (!quote && (CJK_RE.test(core) || (TOKEN_COUNT_HEAD_RE.test(head) && COUNT_OR_SIZE_RE.test(core) && core.length <= 6))) return full;
      return isPlaceholderValue(core) ? full : `${head}${quote}[REDACTED:CREDENTIAL]${quote}${trail}`;
    });
}

export const sanitizeExperienceText = (text: string): string => redactSecrets(stripPrivate(text));
