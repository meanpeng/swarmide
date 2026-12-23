import type { BackendKind, QuotaSnapshot } from '@swarmide/shared';
import type { SupplementalSnapshot } from '../../adapters/types';
import type { Store } from '../../db/store';
import { readJsonMeta, writeJsonMeta } from '../context';

const QUOTA_ACCOUNTS_KEY = 'quota_accounts_v1';

/**
 * Account labels (and the tier settings keyed by them) must not move when the source reorders, adds or drops
 * accounts, so each account keeps the number it was first seen with.
 */
export function labelQuotaAccounts(store: Store, backend: BackendKind, snapshots: readonly SupplementalSnapshot[]): QuotaSnapshot[] {
  const registry = readJsonMeta<Partial<Record<BackendKind, string[]>>>(store, QUOTA_ACCOUNTS_KEY, {});
  const known = [...(registry[backend] ?? [])];
  for (const { accountKey } of snapshots) if (accountKey && !known.includes(accountKey)) known.push(accountKey);
  if (known.length > (registry[backend]?.length ?? 0)) writeJsonMeta(store, QUOTA_ACCOUNTS_KEY, { ...registry, [backend]: known });
  return snapshots
    .map(({ accountKey, ...snapshot }) => {
      const slot = accountKey && known.length > 1 ? known.indexOf(accountKey) + 1 : 0;
      const plan = snapshot.plan ? ` · ${snapshot.plan}` : '';
      return { slot, snapshot: slot ? { ...snapshot, group: `账号 ${slot}${plan}` } : snapshot };
    })
    .sort((a, b) => a.slot - b.slot)
    .map((entry) => entry.snapshot);
}
