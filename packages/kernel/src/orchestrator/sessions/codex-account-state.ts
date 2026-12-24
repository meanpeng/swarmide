import { LOCAL_CODEX_ACCOUNT, type SeatId, type TaskId } from '@swarmide/shared';
import { LOCAL_ACCOUNT_HOME } from '../../adapters/types';
import type { Store } from '../../db/store';
import { readJsonMeta, writeJsonMeta } from '../context';

const STATE_KEY = 'codex_accounts_v1';
/** How long an account that ran out without a known reset time is left alone; doubled while it keeps running out. */
const COOLDOWN_MS = 5 * 60_000;
const PAST_RESET_MS = 60_000;
const COOLDOWN_MAX_MS = 60 * 60_000;
const MARK_KEPT_MS = 6 * 60 * 60_000;

/** Everything the kernel stores about an account. No e-mail address and nothing from its login. */
export interface StoredCodexAccount {
  id: string;
  number: number;
  home: string;
  enabled: boolean;
  plan: string | null;
  needsLogin: boolean;
  /** Hash of user and workspace; accounts sharing it share one quota. */
  identity: string | null;
}

/** A seat stopped by the quota whose switch is not finished. Written with the seat's status, so a crash cannot lose it. */
export interface BlockedSeat {
  taskId: TaskId;
  seatId: SeatId;
  /** Home the turn ran out on; '' when the seat only needs another try on the current account. */
  home: string;
}

interface SpentMark {
  until: number;
  /** False for a cooldown without any reset time. */
  known: boolean;
  at: number;
  cooldown: number;
}

export interface CodexAccountState {
  autoSwitch: boolean;
  currentId: string;
  nextNumber: number;
  /** In the order they are tried. */
  accounts: StoredCodexAccount[];
  /** By `quotaKey`. */
  spent: Record<string, SpentMark>;
  blocked: BlockedSeat[];
  /**
   * Homes this database created or gave up. Only these may be cleared at startup: other databases can keep their
   * accounts under the same data directory.
   */
  ownedHomes: string[];
}

const localAccount = (): StoredCodexAccount => ({
  id: LOCAL_CODEX_ACCOUNT,
  number: 1,
  home: LOCAL_ACCOUNT_HOME,
  enabled: true,
  plan: null,
  needsLogin: false,
  identity: null,
});

export function readAccountState(store: Store): CodexAccountState {
  const raw = readJsonMeta<Partial<CodexAccountState>>(store, STATE_KEY, {});
  const accounts = raw.accounts?.length ? raw.accounts : [localAccount()];
  return {
    autoSwitch: raw.autoSwitch ?? true,
    currentId: accounts.some((a) => a.id === raw.currentId) ? raw.currentId! : LOCAL_CODEX_ACCOUNT,
    nextNumber: raw.nextNumber ?? 2,
    accounts,
    spent: raw.spent ?? {},
    blocked: raw.blocked ?? [],
    ownedHomes: raw.ownedHomes ?? [],
  };
}

export const writeAccountState = (store: Store, state: CodexAccountState): CodexAccountState => writeJsonMeta(store, STATE_KEY, state);

export const quotaKey = (a: StoredCodexAccount): string => a.identity ?? a.id;
export const currentOf = (s: CodexAccountState): StoredCodexAccount => s.accounts.find((a) => a.id === s.currentId)!;

/** A mark outranks any later reading that shows room: readings can lag behind the refusal that set the mark. */
export function spentMark(s: CodexAccountState, a: StoredCodexAccount, now: number): SpentMark | null {
  const mark = s.spent[quotaKey(a)];
  return mark && mark.until > now ? mark : null;
}

export function setSpent(s: CodexAccountState, a: StoredCodexAccount, resetsAt: number | null, now: number): void {
  const key = quotaKey(a);
  const last = s.spent[key];
  for (const [k, m] of Object.entries(s.spent)) if (m.until <= now && now - m.at > MARK_KEPT_MS) delete s.spent[k];
  if (resetsAt !== null && resetsAt > now) s.spent[key] = { until: resetsAt, known: true, at: now, cooldown: 0 };
  else {
    // A reset that has already passed: usable any moment now, so worth another try soon.
    const first = resetsAt === null ? COOLDOWN_MS : PAST_RESET_MS;
    const repeated = last && last.cooldown > 0 && now - last.at <= MARK_KEPT_MS;
    const cooldown = repeated ? Math.min(last.cooldown * 2, COOLDOWN_MAX_MS) : first;
    s.spent[key] = { until: now + cooldown, known: resetsAt !== null, at: now, cooldown };
  }
}

/** The enabled accounts to try after the current one, in order and wrapping around; same-quota accounts count as one. */
export function candidatesOf(s: CodexAccountState, now: number): StoredCodexAccount[] {
  const at = s.accounts.findIndex((a) => a.id === s.currentId);
  const current = quotaKey(currentOf(s));
  return [...s.accounts.slice(at + 1), ...s.accounts.slice(0, at)].filter(
    (a) => a.enabled && quotaKey(a) !== current && !spentMark(s, a, now),
  );
}

/** The enabled accounts with a known reset time in (`after`, `until`]. An expired mark stays readable for this. */
export const resetsWithin = (s: CodexAccountState, after: number, until = Infinity): { id: string; until: number }[] =>
  s.accounts.flatMap((a) => {
    const mark = a.enabled ? s.spent[quotaKey(a)] : undefined;
    return mark?.known && mark.until > after && mark.until <= until ? [{ id: a.id, until: mark.until }] : [];
  });

/** When the first enabled account is known to recover; null when no reset time is known. */
export function earliestReset(s: CodexAccountState, now: number): number | null {
  const times = resetsWithin(s, now).map((r) => r.until);
  return times.length ? Math.min(...times) : null;
}
