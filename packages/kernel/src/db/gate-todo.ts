import { DECISION_GATE_KINDS } from '@swarmide/shared';
import { placeholders } from './database';

export const gateTodoCondition = `g.owner = 'user' AND g.kind IN (${placeholders(DECISION_GATE_KINDS.length)})`;
export const gateTodoKinds = DECISION_GATE_KINDS;
