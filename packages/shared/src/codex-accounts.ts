import type { EpochMs } from './core';
import type { QuotaSnapshot } from './metrics';

/** The built-in account: the login of the user's own Codex. It cannot be removed or signed in from the app. */
export const LOCAL_CODEX_ACCOUNT = 'local';

export interface CodexAccountView {
  id: string;
  /** Fixed for the account's lifetime; reordering does not change it. The board only ever names an account by it. */
  number: number;
  /** Known once the account was read in this run. Never leaves the settings page. */
  email: string | null;
  plan: string | null;
  enabled: boolean;
  current: boolean;
  needsLogin: boolean;
  /** Known to be used up until then; null when it is not, or when the reset time is unknown. */
  spentUntil: EpochMs | null;
  quota: QuotaSnapshot | null;
}

export interface CodexAccountsView {
  /** False when the running engine cannot manage accounts. */
  supported: boolean;
  autoSwitch: boolean;
  /** In the order they are tried. */
  accounts: CodexAccountView[];
  /** The sign-in waiting for the browser; `accountId` is null when it adds an account. */
  login: { accountId: string | null; expiresAt: EpochMs } | null;
  /** Outcome of the latest sign-in in this run. */
  loginResult: { ok: boolean; message: string } | null;
}
