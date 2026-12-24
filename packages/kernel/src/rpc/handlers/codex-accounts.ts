import type { Coordinator } from '../../orchestrator/coordinator';
import type { DomainHandlers } from './types';

type CodexAccountCommands =
  | 'codexAccounts/get'
  | 'codexAccounts/login'
  | 'codexAccounts/cancelLogin'
  | 'codexAccounts/update'
  | 'codexAccounts/setCurrent'
  | 'codexAccounts/remove'
  | 'codexAccounts/setAutoSwitch';

/** Only the settings page reaches these: agents have no tool for accounts, and the results carry e-mail addresses. */
export function createCodexAccountHandlers({ codexAccounts }: Coordinator): DomainHandlers<CodexAccountCommands> {
  return {
    'codexAccounts/get': () => codexAccounts.get(),
    'codexAccounts/login': (p) => codexAccounts.startLogin(p.accountId ?? null),
    'codexAccounts/cancelLogin': () => codexAccounts.cancelLogin(),
    'codexAccounts/update': (p) => codexAccounts.update(p),
    'codexAccounts/setCurrent': (p) => codexAccounts.setCurrent(p.accountId),
    'codexAccounts/remove': (p) => codexAccounts.remove(p.accountId),
    'codexAccounts/setAutoSwitch': (p) => codexAccounts.setAutoSwitch(p.enabled),
  };
}
