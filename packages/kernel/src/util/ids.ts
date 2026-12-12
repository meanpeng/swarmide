import { createHash, randomBytes, randomUUID } from 'node:crypto';

/** Opaque kernel id: `<prefix>_<12 url-safe chars>`. */
export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(9).toString('base64url')}`;
}

export function newUuid(): string {
  return randomUUID();
}

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Short, filesystem/branch-safe slug of an id (drops the prefix). */
export function shortOf(id: string, len = 8): string {
  const tail = id.includes('_') ? id.slice(id.indexOf('_') + 1) : id;
  return (
    tail
      .replace(/[^A-Za-z0-9]/g, '')
      .slice(0, len)
      .toLowerCase() || sha256(id).slice(0, len)
  );
}
