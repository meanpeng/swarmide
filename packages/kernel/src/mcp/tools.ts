import type { SeatRole } from '@swarmide/shared';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  leadOnly: boolean;
}

const S = (description?: string, extra?: Record<string, unknown>) => ({ type: 'string', ...(description ? { description } : {}), ...extra });
const E = (values: string[], description?: string) => ({ type: 'string', enum: values, ...(description ? { description } : {}) });
const I = (extra?: Record<string, unknown>) => ({ type: 'integer', ...extra });
const B = (description?: string) => ({ type: 'boolean', ...(description ? { description } : {}) });
const A = (items: Record<string, unknown>, extra?: Record<string, unknown>) => ({ type: 'array', items, ...extra });
const O = (properties: Record<string, unknown>, required?: string[], extra?: Record<string, unknown>) => ({
  type: 'object', properties, ...(required ? { required } : {}), additionalProperties: false, ...extra,
});
const tool = (name: string, description: string, inputSchema: Record<string, unknown>, leadOnly = false): McpToolDefinition =>
  ({ name, description, inputSchema, leadOnly });

const BACKENDS = ['claude-code', 'codex', 'antigravity'];
const EXP_CATS = ['convention', 'pitfall', 'playbook', 'preference'];

const WORKER_TOOLS: readonly McpToolDefinition[] = [
  tool('board_post', 'Post a message to active seats. Use silent for informational updates that need no new turn.',
    O({ to: A(S(), { description: 'Target seat handles (or seat ids) in this task.' }), text: S('Message body.'), refs: A(I(), { description: 'Referenced board sequence numbers.' }), silent: B('Record on the board without delivering or waking a seat.') }, ['text'])),
  tool('board_read', 'Read board messages from the current task. Prefer exact seqs supplied by assignments and reviews; use a cursor for discovery.',
    O({ seqs: A(I()), since: I(), limit: I({ minimum: 1, maximum: 200 }), includeSteps: B('Include agent message steps and tool details only when needed for inspection.') })),
  tool('handoff', 'Hand off completed or intermediate work to another active seat in this task.',
    O({ to: S('Recipient seat handle or seat id.'), summary: S('Concise handoff summary.'), refs: A(I()) }, ['to', 'summary'])),
  tool('prepare_delivery_check', 'Commit the candidate in your own Git worktree before verification. Run project setup if needed, then run the relevant checks in the returned worktree using your normal command tool.',
    O({ assignmentId: S('Your assignment ID from the assign handoff.'), summary: S('Short commit summary for the candidate.') }, ['assignmentId'])),
  tool('submit_for_review', 'Submit the current assignment for review. For a prepared Git candidate, include the checks you actually ran.',
    O({
      checker: S('Optional checker seat handle; defaults to assigned checkers.'),
      summary: S('First round: changes, risks and verification. Later rounds: fixes since the previous delivery, retest results and remaining risks.'),
      assignmentId: S('Which of your open assignments this delivery is for. Required for a prepared check or when you have more than one open assignment.'),
      verification: O({
        preparedSeq: I({ minimum: 1 }),
        checks: A(O({ command: S(undefined, { maxLength: 500 }), exitCode: I({ minimum: 0, maximum: 255 }), output: S('Relevant log excerpt without secrets. Prefer a short test summary or the actual failure.') }, ['command', 'exitCode', 'output']), { minItems: 1, maxItems: 8 }),
      }, ['preparedSeq', 'checks'], { description: 'Author-reported results for the exact prepared candidate. Any non-zero exitCode rejects submission as verification_failed; if a check failed transiently and later passed on the same candidate, report only the final passing run (note retries in summary).' }),
    })),
  tool('run_review_check', 'As an assigned reviewer, list configured npm checks on the submitted commit, or run one in an isolated snapshot. Omit script to list. Optionally pass filter (safe test file path or pattern) to run a targeted subset. A started check delivers its result on the board when finished; if isolated sandbox limits (such as libxcrun or localhost) cause a failure, the result sets sandboxLimited=true with an explanation. Continue the review after that notification.',
    O({ assignmentId: S(), round: I({ minimum: 1 }), reviewedSha: S('Full commit SHA from the review request.'), script: S('Script name from the list, such as test or lint.', { maxLength: 100 }), filter: S('Optional safe test file path or filter pattern (no flags or path traversal) forwarded via `--` to run a targeted subset.', { maxLength: 200 }) }, ['assignmentId', 'round', 'reviewedSha'])),
  tool('review_verdict', 'Record a review verdict. Mark real functional bugs, contract violations, data loss or corruption, security issues, build or test failures, and hard-constraint breaches as blockers within the stated architecture (such as a single process, connection, or writer). Put style preferences such as naming or line endings, unmerged draft migrations, and hypothetical issues outside the stated architecture or task scope in suggestions.',
    O({
      assignmentId: S(), round: I({ minimum: 1, description: 'Round from the review_request.' }),
      reviewedSha: S('Exact delivery SHA from review_request. Inspect this commit when reviewing code.'),
      verdict: E(['approve', 'changes_requested']),
      stopReview: B('Return immediately only if a documented blocker prevents meaningful review by the other reviewers, for example an unusable candidate. Otherwise the kernel collects all verdicts for this commit.'),
      blockers: A({ type: 'object', properties: { file: S(), line: { type: ['integer', 'null'], description: 'Positive source line for a blocking finding.' }, repro: S(), why: S() }, required: ['file', 'repro', 'why'] }),
      suggestions: A(S()),
    }, ['assignmentId', 'round', 'reviewedSha', 'verdict'])),
  tool('dispute', 'Raise a dispute on a review item or decision for lead/user arbitration.',
    O({ item: S(), reason: S(), assignmentId: S() }, ['item', 'reason'])),
  tool('ask_user', 'Ask the user 1-6 structured multiple-choice questions in one call (prefer 1-4), shown as an option card instead of free text. Lead: use this first whenever you need to clarify requirements, confirm priorities or weigh multi-dimensional trade-offs; put the recommended option first and label it "(Recommended)" (or set recommendedIndex). Offer clear, mutually exclusive options; set multiSelect for non-exclusive choices. Look up simple facts yourself before asking. Legacy single-question input { question, options } still works. When the lead has full access: member questions go to the lead for a decision; the lead\'s own questions go to the user and, after timeoutSeconds (default 120) without any user interaction, the kernel auto-adopts each recommended option (explicit recommendedIndex, else a "(Recommended)"/"（推荐）" option, else the first option) and sends you a receipt, so keep working on what you can meanwhile and state assumptions in your delivery.',
    O({
      questions: A(O({
        question: S('Question text.'),
        options: A(S(), { description: 'Candidate options; put the recommended one first. Omit for pure free-text questions.' }),
        multiSelect: B('Allow selecting several options.'),
        recommendedIndex: I({ minimum: 0, description: 'Index of the recommended option in options.' }),
      }, ['question']), { minItems: 1, maxItems: 6, description: 'Structured questions asked together.' }),
      timeoutSeconds: I({ minimum: 30, maximum: 600, description: 'Full-access lead only: seconds before recommended options are auto-adopted. Default 120.' }),
      question: S('Legacy single-question form (used when questions is omitted).'),
      options: A(S(), { description: 'Legacy single-question options.' }),
      multiSelect: B('Legacy single-question multi-select flag.'),
    })),
  tool('request_staff', 'Request the lead seat to consider hiring additional staff.',
    O({ reason: S(), suggestedRole: S() }, ['reason'])),
  tool('report_done', 'Commit any pending worktree changes (kernel auto-commit) and report work completion to the lead.',
    O({ summary: S() }, ['summary'])),
  tool('submit_brainstorm', 'Submit a private draft during a blind read-only brainstorm. Hidden until all participants submit.',
    O({ draft: S(), title: S(), pros: A(S()), tradeoffs: A(S()) }, ['draft'])),
  tool('experience_search', 'Search workspace-private shared and seat project experiences (supports Chinese/English keywords). Available to all seats including read-only seats.',
    O({ query: S('Optional search keywords (CJK or English).'), scope: E(['all', 'shared', 'seat'], 'Filter scope; default all (shared + own seat; for lead with currentTaskOnly/sourceTaskId and no seatHandle, includes all seats).'), seatHandle: S('Lead only: inspect a specific member seat handle.'), category: E(EXP_CATS), currentTaskOnly: B('Only return entries created or updated during the current task.'), sourceTaskId: S('Optional task ID filter (entries created or updated during that task).'), includeExpired: B('Include soft-expired entries; default false.'), limit: I({ minimum: 1, maximum: 50 }) })),
  tool('experience_get', 'Read full details of one or more workspace experience entries by ID (increments hit count).',
    O({ ids: A(S(), { minItems: 1, maxItems: 10 }) }, ['ids'])),
  tool('experience_record', 'Incrementally create, update, or soft-expire an atomic workspace experience entry. Only record cross-task reusable pitfalls, rules, tactics, or user preferences—leave one-off implementation details in code comments and tests. Lead may update or expire any workspace entry (shared or any seat); members may only modify their own seat entries.',
    O({
      action: E(['create', 'update', 'expire']),
      scope: E(['seat', 'shared'], 'For create only; default seat. Only lead may write shared.'),
      entryId: S('Required for update and expire.'),
      category: E(EXP_CATS, 'Required for create.'),
      title: S('Concise single-line title (<= 60 chars). Required for create.', { maxLength: 60 }),
      detail: S('Actionable detail (<= 600 chars). Required for create.', { maxLength: 600 }),
      paths: A(S(), { maxItems: 10, description: 'Optional related workspace relative paths; omit for non-code, coordination, or process lessons.' }),
    }, ['action'])),
];

const LEAD_ONLY_TOOLS: readonly McpToolDefinition[] = [
  tool('seat_context', 'Read member context usage, or compact or reset an idle member session. Reset discards the model conversation context.',
    O({ action: E(['inspect', 'compact', 'reset']), seatHandle: S('Member handle or id. Omit with inspect to see all active members.') }, ['action']), true),
  tool('rollback_seat', 'Rewind an idle write member to before one of their turns. restore_files also restores their isolated worktree and saves a recovery ref.',
    O({ seatHandle: S('Member handle or id.'), turnSeq: I({ minimum: 1, description: 'Member agent_message sequence. Defaults to the latest checkpoint.' }), mode: E(['keep_changes', 'restore_files']) }, ['seatHandle', 'mode']), true),
  tool('fork_seat', 'Create an isolated task from a member worktree checkpoint and continue from their historical conversation.',
    O({ seatHandle: S('Member handle or id.'), turnSeq: I({ minimum: 1, description: 'Member agent_message sequence. Defaults to the latest checkpoint for the requested phase.' }), phase: E(['before', 'after'], 'Defaults to after.') }, ['seatHandle']), true),
  tool('check_resources', 'Inspect live subscription quota across backends (including multi-account Codex pools when Magpie is active), available models with a compact empirical résumé line per model (backends[].models[].profile), user-set subscription tier (pools[].tier: 1X|5X|20X|null; reference only, independent of plan), and active seats before hiring, assigning, or switching models.',
    O({ refresh: B('Refresh live quotas before reading (default true).'), includeProfiles: B('Attach the compact model résumé line to each model (default true).') }), true),
  tool('set_task_contract', 'Set the task acceptance criteria before assigning work. For Git projects, name existing npm checks that should gate the final integrated candidate.',
    O({ doneCriteria: A(S()), constraints: A(S()), outOfScope: A(S()), integrationChecks: A(S(), { minItems: 1, maxItems: 8, description: 'Existing project npm script names, such as test or typecheck. Omit to preserve the current list.' }) }, ['doneCriteria']), true),
  tool('propose_staffing', 'Propose seats to hire. With lead full access, the proposal is approved and seats are provisioned immediately. Otherwise the user approves.',
    O({
      rationale: S(),
      rows: A({
        type: 'object',
        properties: {
          handle: S('简洁直观的中文岗位名（如「内核开发」「界面开发」「代码审查」）；默认优先使用中文，仅当用户明确指定英文名时才使用英文。'),
          charter: { type: 'object', properties: { responsibility: S(), deliverables: A(S()), ownedPaths: A(S()), forbidden: A(S()), autoApproveCommands: A(S()) }, required: ['responsibility'] },
          model: { type: 'object', properties: { backend: E(BACKENDS), modelId: S(), effort: { type: ['string', 'null'] } }, required: ['backend', 'modelId'] },
          permission: E(['read_only', 'ask', 'auto_edit', 'full_access']),
          access: E(['read', 'write']),
          checks: A(S()),
          candidateId: { type: ['string', 'null'] },
        },
        required: ['handle', 'charter', 'model', 'permission', 'access'],
      }, { minItems: 1 }),
    }, ['rows']), true),
  tool('pending_decisions', 'List unresolved decisions delegated to the lead in full-access mode.', O({}), true),
  tool('resolve_decision', 'Full-access lead only. Answer a member question, send a review back for fixes or explicitly waive its blockers with rationale, decide a staffing proposal, or wait for member quota. Use switch_model to replace a quota-blocked model.',
    O({ gateSeq: I({ minimum: 1 }), decision: E(['answer', 'reopen', 'waive', 'approve', 'reject', 'wait']), answer: S(), selectedOption: S(), answers: A(O({ questionIndex: I({ minimum: 0 }), selectedOptions: A(S()), customText: S(), skipped: B() }, ['questionIndex', 'selectedOptions']), { description: 'Per-question answers when the member asked several questions.' }), rationale: S('Required for review decisions.') }, ['gateSeq', 'decision']), true),
  tool('retry_seat', 'Full-access lead only. Retry a member after a recoverable runtime or provisioning failure.',
    O({ seatHandle: S() }, ['seatHandle']), true),
  tool('resume_collaboration', 'Full-access lead only. Resume member scheduling after correcting a collaboration loop.', O({}), true),
  tool('assign', 'Assign a work brief to an active member seat.',
    O({ seatHandle: S(), brief: S('State the goal, known facts, edit scope, hard constraints, deliverable, acceptance evidence and any upstream handoff. Reference decisions or integrated commits. Leave implementation choices to the assignee.'), checkers: A(S()), refs: A(I(), { maxItems: 10, description: 'Board sequence numbers for relevant user decisions, scope or authorization.' }), allowExtraReviewRound: B('Reserve one additional round of independent review for a large assignment before escalating unresolved blockers.') }, ['seatHandle', 'brief']), true),
  tool('dismiss', 'Dismiss an active member seat.',
    O({ seatHandle: S(), discardUnmergedWork: B() }, ['seatHandle']), true),
  tool('rename_seat', 'Rename a seat handle in place without dismissing or rehiring. Automatically updates the workspace roster and migrates all seat-scoped project experiences and Markdown mirrors.',
    O({ seatHandle: S('Current seat handle or seat id.'), newHandle: S('New seat handle (prefer concise Chinese names unless the user asked for English).') }, ['seatHandle', 'newHandle']), true),
  tool('start_brainstorm', 'Start a read-only blind brainstorm across selected active seats.',
    O({ topic: S(), participants: A(S(), { minItems: 1 }) }, ['topic', 'participants']), true),
  tool('arbitrate_review', 'Lead arbitration: demote false or premise-violating review blockers in the current round to suggestions with an explicit audited rationale. If all blockers in the round are demoted and all reviewers have reported, the delivery becomes accepted and any pending review escalation is cleared.',
    O({ assignmentId: S('Assignment ID whose review blockers are being arbitrated.'), round: I({ minimum: 1, description: 'Current review round of the assignment.' }), demoteIndices: A(I({ minimum: 0 }), { description: "0-based indices into the round's deduplicated blockers list to demote to suggestions." }), demoteAll: B('When true, demote every blocker in this round to suggestions.'), rationale: S('Required justification explaining why the demoted blocker(s) violate stated architecture premises or are non-blocking. Permanently recorded on the board.', { minLength: 6 }) }, ['assignmentId', 'round', 'rationale']), true),
  tool('accept_and_merge', 'Integrate the exact submitted commit after all assigned reviewers approve the round or the blockers are explicitly waived. For Git tasks, returns integrationWorktree along with integrationHead.',
    O({ seatHandle: S(), assignmentId: S() }), true),
  tool('run_integration_checks', 'Run npm check scripts directly inside the task integration branch worktree (rather than the base branch) and return each command, exitCode, status, and trimmed log excerpt. Defaults to the task contract integrationChecks when scripts is omitted.',
    O({ scripts: A(S('Existing project npm script name, such as test or typecheck.', { maxLength: 100 }), { minItems: 1, maxItems: 8, description: 'Optional npm script names to execute; defaults to task.contract.integrationChecks.' }) }), true),
  tool('switch_model', 'Manually switch a seat model (explicit reassignment; no automatic cross-backend fallback).',
    O({ seatHandle: S(), backend: E(BACKENDS), modelId: S(), effort: { type: ['string', 'null'] } }, ['seatHandle', 'backend', 'modelId']), true),
  tool('draft_field_record', 'Legacy single-record form of submit_field_records.',
    O({ seatHandle: S(), summary: S() }, ['seatHandle', 'summary']), true),
  tool('submit_field_records', 'Create, update or rewrite empirical model records for member segments that did substantive work (see the closing checklist). Submitting changed content for an existing or revoked segment updates and re-activates it. With lead full access records are saved at once (user can undo); otherwise the user confirms one batch card. Never evaluate the lead seat.',
    O({
      records: A(O({
        seatHandle: S('Member handle or seat id.'),
        summary: S('Concrete, neutral model behaviour observation useful for future model selection (<= 160 chars): state observable tendencies, review/rework patterns or boundaries. Avoid generic praise and do not force faults. No paths, file names, project names, links, task titles or secrets.', { maxLength: 160 }),
        segmentId: S('Model segment from the closing checklist; defaults to the latest segment with substantive work.'),
        roleCategory: E(['impl', 'review', 'design', 'verify', 'debug'], 'Defaults from the seat charter.'),
        confounders: A(E(['spec_change', 'env_infra', 'quota_limit', 'merge_conflict']), { description: 'Non-model causes that distorted this segment; such records are excluded from rework rates.' }),
      }, ['seatHandle', 'summary']), { minItems: 1, maxItems: 12 }),
    }, ['records']), true),
  tool('revoke_field_records', 'Revoke (soft-delete) empirical model records by recordIds, seatHandle (current task), or taskId; automatically recalculates L2 metrics and updates the roster.md mirror.',
    O({
      recordIds: A(S('Specific field record IDs to revoke.')),
      seatHandle: S('Revoke active/draft records of this member seat in the current task.'),
      taskId: S('Revoke all records of a task; defaults to current task when neither recordIds nor seatHandle is provided.'),
      reason: S('Optional short reason for revoking.'),
    }), true),
  tool('propose_profile_update', 'Create, update, promote or archive structured claims on a model\'s profile (strengths/weaknesses/cautions/observations, at most 4/4/3/3, each at most 60 characters). Every claim must cite confirmed member-seat records of the same model (never the lead seat itself); promotion to stable needs evidence from at least 2 different tasks. With lead full access changes apply immediately with a rollbackable revision; otherwise the user approves.',
    O({
      profileKey: S('backend::modelId (effort suffix is ignored). Alternatively pass backend + modelId.'),
      backend: E(BACKENDS), modelId: S(),
      rationale: S('Why the change is justified.'),
      ops: A({
        type: 'object',
        properties: {
          op: E(['add', 'update', 'promote', 'archive']),
          claimId: S('Required for update / promote / archive.'),
          kind: E(['strengths', 'weaknesses', 'cautions', 'observations'], 'Required for add.'),
          text: S(undefined, { maxLength: 60 }),
          evidenceRecordIds: A(S()),
          promote: B('For add: create directly as stable (needs evidence from 2+ tasks).'),
        },
        required: ['op'],
      }, { minItems: 1, maxItems: 8 }),
    }, ['rationale', 'ops']), true),
  tool('talent_profile_get', 'Read one model\'s full empirical profile on demand: per (effort, role) metrics with denominators, structured claims and the latest records.',
    O({ profileKey: S('backend::modelId'), backend: E(BACKENDS), modelId: S() }), true),
  tool('sync_worktree', "Bring the latest integration-branch commits into a write seat's worktree (all write seats when seatHandle is omitted). Dirty worktrees are skipped by default; pass stashDirty=true to atomically stash uncommitted/untracked edits, merge, and restore (rolls back cleanly on conflict). `assign` already syncs clean worktrees automatically.",
    O({ seatHandle: S('Optional write seat handle; omit to sync every write seat.'), stashDirty: B('When true, atomically stash uncommitted/untracked changes before syncing and pop them back after; rolls back without data loss on conflict.') }), true),
  tool('experience_promote', 'Promote a seat-scoped experience entry to the workspace shared layer so every seat inherits it.',
    O({ entryId: S('Experience entry ID to promote.') }, ['entryId']), true),
];

export const ALL_MCP_TOOLS: readonly McpToolDefinition[] = [...WORKER_TOOLS, ...LEAD_ONLY_TOOLS];
const BY_NAME = new Map<string, McpToolDefinition>(ALL_MCP_TOOLS.map((t) => [t.name, t]));

export function toolsForRole(role: SeatRole): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
  return (role === 'lead' ? ALL_MCP_TOOLS : WORKER_TOOLS).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

export function isToolAllowedForRole(name: string, role: SeatRole): boolean {
  const def = BY_NAME.get(name);
  return Boolean(def && (!def.leadOnly || role === 'lead'));
}

export const isKnownTool = (name: string): boolean => BY_NAME.has(name);
