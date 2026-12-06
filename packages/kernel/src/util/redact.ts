/**
 * Offline secret redaction & <private> tag stripping for local experience storage.
 * Zero external dependencies; designed to prevent accidental credential leakage into SQLite / Markdown mirrors
 * without falsely redacting common documentation placeholders or unquoted CJK prose.
 */

const ALREADY_REDACTED_RE = /^\[REDACTED(?::[^\]]*)?\]$/i;
const ANGLE_PLACEHOLDER_RE = /^<[^<>\s]+>$/;
const ENV_PLACEHOLDER_RE = /^(?:\$\{[^}]+\}|\$[A-Z_][A-Z0-9_]*|\{\{[^}]+\}\}|%[A-Z_][A-Z0-9_]*%)$/;
const MASK_ONLY_RE = /^[*•xX._-]{3,}$/;
const REPEATED_CHAR_RE = /^([A-Za-z0-9*•._-])\1{5,}$/;
const PLACEHOLDER_PREFIX_RE = /^(?:your|example|sample|dummy|fake|placeholder|changeme|change[-_]me|replace[-_]me|insert|put[-_]your)[-_]/i;
const PLACEHOLDER_EXACT_RE = /^(?:true|false|null|none|nil|undefined|empty|todo|tbd|redacted|example|sample|dummy|fake|placeholder|changeme|change[-_]?me|replace[-_]?me|secret|token|password|passwd|api[-_]?key|key|value|xxx|xxxx|n\/a|na|yes|no|ok|on|off|enabled|disabled|required|optional|missing|expired|invalid|valid)$/i;
const COUNT_OR_SIZE_RE = /^\d+(?:\.\d+)?[kmg]?$/i;
const TOKEN_COUNT_HEAD_RE = /(?:^|[^A-Za-z0-9_])(?:(?:max|min|input|output|window|context|prompt|completion|total|used)[_-])?token\s*[:：]\s*$/i;
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

export function isPlaceholderValue(raw: string): boolean {
  const val = raw.trim();
  if (!val) return true;
  if (ALREADY_REDACTED_RE.test(val)) return true;
  if (ANGLE_PLACEHOLDER_RE.test(val)) return true;
  if (ENV_PLACEHOLDER_RE.test(val)) return true;
  if (MASK_ONLY_RE.test(val)) return true;
  if (REPEATED_CHAR_RE.test(val)) return true;
  if (PLACEHOLDER_EXACT_RE.test(val)) return true;
  if (PLACEHOLDER_PREFIX_RE.test(val)) return true;
  return false;
}

// Match `<private...>` / `</private...>` with tag-name boundary and quote-aware attribute scanning.
const PRIVATE_TAG_RE = /<(\/?)private(?=[\s>/]|$)(?:(?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;

/**
 * Strip `<private>...</private>` blocks (including nested and unclosed `<private>` tags) and replace with `[REDACTED]`.
 * Tag-name boundaries are enforced so unrelated elements like `<private-note>` are preserved untouched.
 */
export function stripPrivate(text: string): string {
  if (!text || !text.toLowerCase().includes('<private')) return text;
  let out = '';
  let cursor = 0;
  let depth = 0;
  for (const m of text.matchAll(PRIVATE_TAG_RE)) {
    const idx = m.index ?? 0;
    const raw = m[0];
    const isClose = m[1] === '/';
    const isSelfClosing = !isClose && raw.endsWith('/>');
    if (!isClose) {
      if (depth === 0) {
        out += text.slice(cursor, idx);
        if (isSelfClosing) {
          out += '[REDACTED]';
          cursor = idx + raw.length;
          continue;
        }
      }
      if (!isSelfClosing) depth++;
    } else if (depth > 0) {
      depth--;
      if (depth === 0) {
        out += '[REDACTED]';
        cursor = idx + raw.length;
      }
    }
  }
  if (depth > 0) {
    out += '[REDACTED]';
  } else {
    out += text.slice(cursor);
  }
  return out;
}

const PRIVATE_KEY_CLOSED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PRIVATE_KEY_UNCLOSED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g;
const URL_CRED_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@:?#]+):([^\s/@?#]+)@/gi;
const BEARER_RE = /\b(Bearer[ \t]+)([^\s'"`]+)/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

// Well-known provider token formats
const OPENAI_STYLE_SK_RE = /\bsk-[A-Za-z0-9_-]{12,}\b/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,}\b/g;
const GITHUB_TOKEN_RE = /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g;
const SLACK_TOKEN_RE = /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g;
const AWS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;

// Generic credential assignments: supports plain keys, quoted JSON/YAML keys, escaped quotes in quoted values,
// Markdown backtick-wrapped values, and unquoted values.
const CRED_ASSIGN_RE = /(["']?\b(?:[A-Za-z0-9_]*[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|pwd|token|secret)\b["']?\s*[:=：]\s*)(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'|`([^`\r\n]*)`|([^\s,;'"`）)》」】，。；：]+))/gi;

function splitTrailingPunct(token: string): { core: string; trail: string } {
  const m = token.match(/^([\s\S]*?)([,;.!?)}\]}）】，。；：]*)$/);
  if (!m) return { core: token, trail: '' };
  let core = m[1]!;
  let trail = m[2]!;
  // Keep balanced closing delimiters for placeholders/markers like `${API_TOKEN}`, `{{token}}`, `[REDACTED:...]`
  while (
    (trail.startsWith('}') && ((core.startsWith('${') && !core.endsWith('}')) || (core.startsWith('{{') && !core.endsWith('}}'))))
    || (trail.startsWith(']') && core.startsWith('[') && !core.endsWith(']'))
  ) {
    core += trail[0]!;
    trail = trail.slice(1);
  }
  return { core, trail };
}

function isRedactedTokenSuffixPlaceholder(token: string, prefixLen: number): boolean {
  if (isPlaceholderValue(token)) return true;
  const suffix = token.slice(prefixLen);
  return isPlaceholderValue(suffix);
}

/**
 * Redact private key blocks, URL credentials, Bearer tokens, JWTs, common provider tokens,
 * and credential assignments while preserving obvious placeholders.
 */
export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;

  // 1. Private key blocks (closed first, then truncated/unclosed)
  out = out.replace(PRIVATE_KEY_CLOSED_RE, '[REDACTED:PRIVATE_KEY]');
  out = out.replace(PRIVATE_KEY_UNCLOSED_RE, '[REDACTED:PRIVATE_KEY]');

  // 2. URL credentials: scheme://user:pass@host -> scheme://[REDACTED:URL_CREDENTIALS]@host
  out = out.replace(URL_CRED_RE, (full, scheme: string, _user: string, pass: string) => {
    if (isPlaceholderValue(pass)) return full;
    return `${scheme}[REDACTED:URL_CREDENTIALS]@`;
  });

  // 3. Bearer tokens
  out = out.replace(BEARER_RE, (full, prefix: string, rawToken: string) => {
    const { core, trail } = splitTrailingPunct(rawToken);
    if (!core || core.length < 8 || isPlaceholderValue(core)) return full;
    return `${prefix}[REDACTED:BEARER_TOKEN]${trail}`;
  });

  // 4. JWT
  out = out.replace(JWT_RE, '[REDACTED:JWT]');

  // 5. Well-known provider tokens
  out = out.replace(OPENAI_STYLE_SK_RE, (m) => (isRedactedTokenSuffixPlaceholder(m, 3) ? m : '[REDACTED:API_KEY]'));
  out = out.replace(GOOGLE_API_KEY_RE, (m) => (isRedactedTokenSuffixPlaceholder(m, 4) ? m : '[REDACTED:GOOGLE_API_KEY]'));
  out = out.replace(GITHUB_TOKEN_RE, (m) => {
    const prefixLen = m.startsWith('github_pat_') ? 11 : 4;
    return isRedactedTokenSuffixPlaceholder(m, prefixLen) ? m : '[REDACTED:GITHUB_TOKEN]';
  });
  out = out.replace(SLACK_TOKEN_RE, (m) => (isRedactedTokenSuffixPlaceholder(m, 5) ? m : '[REDACTED:SLACK_TOKEN]'));
  out = out.replace(AWS_KEY_RE, '[REDACTED:AWS_KEY]');

  // 6. Common credential assignments
  out = out.replace(
    CRED_ASSIGN_RE,
    (full, head: string, dq: string | undefined, sq: string | undefined, bq: string | undefined, uq: string | undefined) => {
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : bq !== undefined ? '`' : '';
      const rawVal = (dq ?? sq ?? bq ?? uq ?? '').trim();
      const { core, trail } = quote ? { core: rawVal, trail: '' } : splitTrailingPunct(rawVal);
      if (!core || core.length < 4) return full;
      // Only exempt unquoted CJK prose and unquoted numeric token-count notes (e.g. `token: 4096`, `token: 过期后自动刷新`);
      // explicit shell/dotenv/config assignments like `export PASSWORD=258194` or quoted values are always redacted.
      if (!quote) {
        if (CJK_RE.test(core)) return full;
        if (TOKEN_COUNT_HEAD_RE.test(head) && COUNT_OR_SIZE_RE.test(core) && core.length <= 6) return full;
      }
      if (isPlaceholderValue(core)) return full;
      return `${head}${quote}[REDACTED:CREDENTIAL]${quote}${trail}`;
    },
  );

  return out;
}

export function sanitizeExperienceText(text: string): string {
  return redactSecrets(stripPrivate(text));
}
