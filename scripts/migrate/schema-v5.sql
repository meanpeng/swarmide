-- SwarmIDE kernel SQLite schema v5 (single unified schema; owner: kernel-eng).
-- Single writer: the kernel. Opened with: PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
-- Hard rule: every seat reference inside a task is the composite (task_id, seat_id),
-- so a message / assignment / approval can never point at another task's seat.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id         TEXT PRIMARY KEY,
  root_dir   TEXT NOT NULL UNIQUE,
  repo_hash  TEXT,                -- sha256(realpath(git common dir)) for external worktree layout
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id                     TEXT PRIMARY KEY,
  title                  TEXT NOT NULL,
  project_id             TEXT REFERENCES projects(id),
  project_dir            TEXT,
  status                 TEXT NOT NULL CHECK (status IN ('active','paused','completed','archived')),
  contract_json          TEXT,         -- TaskContract
  integration_branch     TEXT,
  base_sha               TEXT,
  lead_seat_id           TEXT,         -- set right after the lead seat row is inserted (same txn)
  target_branch          TEXT,         -- user branch the integration branch was cut from (merge target)
  repo_root              TEXT,         -- git toplevel of project_dir (NULL = not a git repo)
  non_git                INTEGER NOT NULL DEFAULT 0,
  non_git_writer_seat_id TEXT,         -- single write seat holding the write lock in non-git projects
  main_dirty_at_start    INTEGER NOT NULL DEFAULT 0,
  pingpong_count         INTEGER NOT NULL DEFAULT 0,
  stall_stage            INTEGER NOT NULL DEFAULT 0,  -- 0 none, 1 lead pinged, 2 user notified
  mcp_calls              INTEGER NOT NULL DEFAULT 0,  -- authorized, parsed swarm MCP tool calls
  mcp_knowledge_reads    INTEGER NOT NULL DEFAULT 0,  -- experience_get / experience_search / talent_profile_get
  mcp_knowledge_writes   INTEGER NOT NULL DEFAULT 0,  -- experience and profile writes
  pause_reason           TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  FOREIGN KEY (id, lead_seat_id) REFERENCES seats(task_id, id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (id, non_git_writer_seat_id) REFERENCES seats(task_id, id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE IF NOT EXISTS talent_candidates (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  backend       TEXT NOT NULL CHECK (backend IN ('claude-code','codex','antigravity')),
  model_id      TEXT NOT NULL,
  effort        TEXT,
  strengths     TEXT NOT NULL DEFAULT '',
  weaknesses    TEXT NOT NULL DEFAULT '',
  available     INTEGER NOT NULL DEFAULT 1,
  roster_anchor TEXT
);

CREATE TABLE IF NOT EXISTS seats (
  id                    TEXT NOT NULL,
  task_id               TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  handle                TEXT NOT NULL,
  role                  TEXT NOT NULL CHECK (role IN ('lead','member')),
  charter_json          TEXT NOT NULL,
  backend               TEXT NOT NULL CHECK (backend IN ('claude-code','codex','antigravity')),
  model_id              TEXT NOT NULL,
  effort                TEXT,
  permission            TEXT NOT NULL CHECK (permission IN ('read_only','ask','auto_edit','full_access')),
  access                TEXT NOT NULL CHECK (access IN ('read','write')),
  ephemeral             INTEGER NOT NULL DEFAULT 0 CHECK (ephemeral IN (0, 1)),
  suppress_roster_refill INTEGER NOT NULL DEFAULT 0 CHECK (suppress_roster_refill IN (0, 1)),
  lifecycle             TEXT NOT NULL CHECK (lifecycle IN ('proposed','approved','provisioning','failed_provisioning','active','dismissed')),
  runtime               TEXT NOT NULL DEFAULT 'idle' CHECK (runtime IN ('idle','queued','running','awaiting_approval','quota_blocked','interrupted','failed')),
  candidate_id          TEXT REFERENCES talent_candidates(id),
  current_session_id    TEXT,
  last_read_seq         INTEGER,
  status_reason         TEXT,
  proposal_seq          INTEGER,
  member_id             TEXT REFERENCES members(id),
  roster_inherited      INTEGER NOT NULL DEFAULT 0 CHECK (roster_inherited IN (0, 1)),
  frozen_reason         TEXT,          -- worktree write lock frozen (Codex orphan, D1)
  crash_count           INTEGER NOT NULL DEFAULT 0,
  created_at            INTEGER NOT NULL,
  dismissed_at          INTEGER,
  PRIMARY KEY (task_id, id),
  UNIQUE (id),
  CHECK (member_id IS NULL OR (role = 'member' AND ephemeral = 0)),
  CHECK (roster_inherited = 0 OR member_id IS NOT NULL)
);
-- handle unique among non-dismissed seats of a task (dismissed handles may be reused by a re-hire)
CREATE UNIQUE INDEX IF NOT EXISTS seats_handle_live ON seats(task_id, handle) WHERE lifecycle <> 'dismissed';
CREATE UNIQUE INDEX IF NOT EXISTS idx_seats_task_member_active ON seats(task_id, member_id)
  WHERE member_id IS NOT NULL AND lifecycle <> 'dismissed';
CREATE INDEX IF NOT EXISTS idx_seats_member ON seats(member_id) WHERE member_id IS NOT NULL;
-- exactly one lead per task
CREATE UNIQUE INDEX IF NOT EXISTS seats_one_lead ON seats(task_id) WHERE role = 'lead';

CREATE TABLE IF NOT EXISTS seat_checks (           -- checker -> author (cross review)
  task_id         TEXT NOT NULL,
  checker_seat_id TEXT NOT NULL,
  author_seat_id  TEXT NOT NULL,
  PRIMARY KEY (task_id, checker_seat_id, author_seat_id),
  FOREIGN KEY (task_id, checker_seat_id) REFERENCES seats(task_id, id) ON DELETE CASCADE,
  FOREIGN KEY (task_id, author_seat_id)  REFERENCES seats(task_id, id) ON DELETE CASCADE,
  CHECK (checker_seat_id <> author_seat_id)
);

-- "本任务允许" grants: scoped to ONE task's seat, never written into the inheritable charter.
CREATE TABLE IF NOT EXISTS seat_session_allow (
  task_id    TEXT NOT NULL,
  seat_id    TEXT NOT NULL,
  pattern    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, seat_id, pattern),
  FOREIGN KEY (task_id, seat_id) REFERENCES seats(task_id, id) ON DELETE CASCADE
);

-- Workspace members own a stable identity across task seats and renames.
CREATE TABLE IF NOT EXISTS members (
  id             TEXT PRIMARY KEY,
  project_dir    TEXT NOT NULL,
  repo_key       TEXT,
  handle         TEXT NOT NULL,
  charter_json   TEXT NOT NULL,
  backend        TEXT NOT NULL,
  model_id       TEXT NOT NULL,
  effort         TEXT,
  permission     TEXT NOT NULL,
  access         TEXT NOT NULL,
  candidate_id   TEXT,
  checks_json    TEXT NOT NULL DEFAULT '[]',
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')),
  avatar_slot    INTEGER NOT NULL,  -- per-project look (shape + colour); allocated at join, kept through rename and retirement
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  retired_at     INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_members_active_handle ON members(project_dir, handle) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS idx_members_avatar_slot ON members(project_dir, avatar_slot);

CREATE TABLE IF NOT EXISTS engine_sessions (
  id                  TEXT PRIMARY KEY,
  task_id             TEXT NOT NULL,
  seat_id             TEXT NOT NULL,
  backend             TEXT NOT NULL CHECK (backend IN ('claude-code','codex','antigravity')),
  native_id           TEXT,
  model_id            TEXT NOT NULL,
  effort              TEXT,
  cwd                 TEXT NOT NULL,
  state               TEXT NOT NULL CHECK (state IN ('starting','ready','closed','crashed')),
  succession_reason   TEXT CHECK (succession_reason IN ('model_switch','summary_relay','crash_restart','manual_reassign')),
  previous_session_id TEXT REFERENCES engine_sessions(id),
  ctx_used            INTEGER,
  ctx_window          INTEGER,
  ctx_used_prov       TEXT CHECK (ctx_used_prov IN ('reported','estimated','unknown')),
  ctx_window_prov     TEXT CHECK (ctx_window_prov IN ('reported','estimated','unknown')),
  input_tokens        INTEGER NOT NULL DEFAULT 0,
  output_tokens       INTEGER NOT NULL DEFAULT 0,
  turns               INTEGER NOT NULL DEFAULT 0,
  output_reported_turns INTEGER NOT NULL DEFAULT 0,
  rate_json           TEXT,
  cache_input_tokens  INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  pid                 INTEGER,
  created_at          INTEGER NOT NULL,
  closed_at           INTEGER,
  FOREIGN KEY (task_id, seat_id) REFERENCES seats(task_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS engine_sessions_native ON engine_sessions(backend, native_id) WHERE native_id IS NOT NULL;

-- Immutable board audit log; seq is per task and monotonic.
CREATE TABLE IF NOT EXISTS board_events (
  task_id            TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  seq                INTEGER NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN ('user_message','agent_message','handoff','review_request','review_verdict','gate','system')),
  from_kind          TEXT NOT NULL CHECK (from_kind IN ('user','seat','kernel')),
  from_seat_id       TEXT,
  from_snapshot_json TEXT,       -- {handle, modelId, backend} at send time
  body               TEXT NOT NULL,
  refs_json          TEXT NOT NULL DEFAULT '[]',
  payload_json       TEXT,
  route_json         TEXT,       -- ComposerRoute for user messages
  client_message_id  TEXT,
  turn_id            TEXT,        -- engine-native turn id (informational; may be NULL before turn_started)
  kernel_turn_id     TEXT,        -- kernel-generated turn id; primary key of turn_summaries / turn steps
  created_at         INTEGER NOT NULL,
  PRIMARY KEY (task_id, seq),
  FOREIGN KEY (task_id, from_seat_id) REFERENCES seats(task_id, id),
  CHECK ((from_kind = 'seat') = (from_seat_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS board_client_msg ON board_events(task_id, client_message_id) WHERE client_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS board_kernel_turn ON board_events(task_id, kernel_turn_id) WHERE kernel_turn_id IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS trg_board_events_immutable BEFORE UPDATE ON board_events
BEGIN
  SELECT RAISE(ABORT, 'board_events is append-only and immutable');
END;

CREATE TABLE IF NOT EXISTS gates (
  task_id    TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  kind       TEXT NOT NULL,
  status     TEXT NOT NULL,
  owner      TEXT NOT NULL CHECK (owner IN ('user','lead')),
  state_json TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, seq),
  FOREIGN KEY (task_id, seq) REFERENCES board_events(task_id, seq) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_gates_pending ON gates(task_id, kind) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS board_event_annotations (
  task_id TEXT NOT NULL,
  seq     INTEGER NOT NULL,
  steer_fallback INTEGER NOT NULL DEFAULT 0 CHECK (steer_fallback IN (0, 1)),
  PRIMARY KEY (task_id, seq),
  FOREIGN KEY (task_id, seq) REFERENCES board_events(task_id, seq) ON DELETE CASCADE
);

-- Recipients + delivery state; composite FK makes cross-task delivery impossible.
CREATE TABLE IF NOT EXISTS deliveries (
  task_id      TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  seat_id      TEXT NOT NULL,
  mode         TEXT NOT NULL CHECK (mode IN ('direct','lead','focus','mention_ref','handoff','broadcast')),
  state        TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','delivered','consumed','failed','unknown_outcome')),
  delivered_at INTEGER,
  PRIMARY KEY (task_id, seq, seat_id),
  FOREIGN KEY (task_id, seq)     REFERENCES board_events(task_id, seq) ON DELETE CASCADE,
  FOREIGN KEY (task_id, seat_id) REFERENCES seats(task_id, id)
);
CREATE INDEX IF NOT EXISTS deliveries_pending ON deliveries(seat_id, state);

-- Structured @-mentions inside a message (references, not recipients).
CREATE TABLE IF NOT EXISTS board_mentions (
  task_id  TEXT NOT NULL,
  seq      INTEGER NOT NULL,
  seat_id  TEXT NOT NULL,
  start_at INTEGER NOT NULL,
  end_at   INTEGER NOT NULL,
  PRIMARY KEY (task_id, seq, seat_id, start_at),
  FOREIGN KEY (task_id, seq)     REFERENCES board_events(task_id, seq) ON DELETE CASCADE,
  FOREIGN KEY (task_id, seat_id) REFERENCES seats(task_id, id)
);

-- Messages may only be delivered to / mention ACTIVE seats (composite FK guarantees same task;
-- these triggers guarantee liveness at insert time).
CREATE TRIGGER IF NOT EXISTS deliveries_require_active
BEFORE INSERT ON deliveries
WHEN (SELECT lifecycle FROM seats WHERE task_id = NEW.task_id AND id = NEW.seat_id) IS NOT 'active'
BEGIN
  SELECT RAISE(ABORT, 'mention_rejected: seat not active in task');
END;
CREATE TRIGGER IF NOT EXISTS mentions_require_active
BEFORE INSERT ON board_mentions
WHEN (SELECT lifecycle FROM seats WHERE task_id = NEW.task_id AND id = NEW.seat_id) IS NOT 'active'
BEGIN
  SELECT RAISE(ABORT, 'mention_rejected: seat not active in task');
END;

-- Composer follow-up Queue: messages held off the board until delivered.
CREATE TABLE IF NOT EXISTS queued_messages (
  id                TEXT PRIMARY KEY,
  task_id           TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  seat_id           TEXT NOT NULL,
  client_message_id TEXT NOT NULL,
  route_json        TEXT NOT NULL,
  draft_json        TEXT NOT NULL,  -- {text, mentions, focusSeatId, attachments}
  reason            TEXT NOT NULL,
  rejections_json   TEXT NOT NULL DEFAULT '[]',
  send_now_at       INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  FOREIGN KEY (task_id, seat_id) REFERENCES seats(task_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS queued_messages_client ON queued_messages(task_id, client_message_id);

CREATE TABLE IF NOT EXISTS worktrees (
  task_id          TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  seat_id          TEXT,             -- NULL = integration worktree
  repo_root        TEXT NOT NULL,
  path             TEXT NOT NULL UNIQUE,
  branch           TEXT NOT NULL,
  base_sha         TEXT NOT NULL,
  head_sha         TEXT,
  cloned_deps_json TEXT NOT NULL DEFAULT '[]',
  state            TEXT NOT NULL CHECK (state IN ('creating','ready','merging','conflicted','merged','removed')),
  created_at       INTEGER NOT NULL,
  FOREIGN KEY (task_id, seat_id) REFERENCES seats(task_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS worktrees_one_per_seat ON worktrees(task_id, IFNULL(seat_id, '')) WHERE state <> 'removed';

CREATE TABLE IF NOT EXISTS pending_worktree_cleanups (
  worktree_path         TEXT PRIMARY KEY,
  task_id               TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  seat_id               TEXT NOT NULL,
  repo_root             TEXT NOT NULL,
  branch                TEXT NOT NULL,
  discard_unmerged_work INTEGER NOT NULL DEFAULT 0 CHECK (discard_unmerged_work IN (0, 1)),
  created_at            INTEGER NOT NULL,
  last_error            TEXT,
  last_attempt_at       INTEGER,
  FOREIGN KEY (task_id, seat_id) REFERENCES seats(task_id, id) ON DELETE CASCADE
);

-- Durable merge intent journal for crash-consistent merge/apply & startup reconciliation.
CREATE TABLE IF NOT EXISTS merge_intents (
  id                   TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  repo_root            TEXT NOT NULL,
  target_branch        TEXT NOT NULL,
  target_ref           TEXT NOT NULL,
  expected_target_head TEXT NOT NULL,
  candidate_sha        TEXT NOT NULL,
  integration_path     TEXT NOT NULL,
  stash_sha            TEXT,
  stash_message        TEXT,
  stash_restored       INTEGER NOT NULL DEFAULT 0 CHECK (stash_restored IN (0, 1)),
  merged_sha           TEXT,
  receipt_seq          INTEGER,
  cleanup_pending      INTEGER NOT NULL DEFAULT 0 CHECK (cleanup_pending IN (0, 1)),
  state                TEXT NOT NULL CHECK (state IN ('pending','completed','aborted','needs_reconcile')),
  note                 TEXT,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS merge_intents_pending ON merge_intents(state, created_at) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS merge_intents_cleanup ON merge_intents(cleanup_pending, updated_at) WHERE state = 'completed' AND cleanup_pending = 1;

CREATE TABLE IF NOT EXISTS assignments (
  id                TEXT PRIMARY KEY,
  task_id           TEXT NOT NULL,
  seat_id           TEXT NOT NULL,
  title             TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 60),
  brief             TEXT NOT NULL,
  state             TEXT NOT NULL CHECK (state IN ('briefed','working','in_review','changes_requested','accepted','escalated','cancelled')),
  review_round      INTEGER NOT NULL DEFAULT 0,
  round_limit       INTEGER,         -- NULL = orchestrator default (maxReviewRounds)
  delivery_sha      TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  UNIQUE (task_id, id),
  FOREIGN KEY (task_id, seat_id) REFERENCES seats(task_id, id)
);

CREATE TABLE IF NOT EXISTS assignment_checkers (
  task_id         TEXT NOT NULL,
  assignment_id   TEXT NOT NULL,
  checker_seat_id TEXT NOT NULL,
  PRIMARY KEY (task_id, assignment_id, checker_seat_id),
  FOREIGN KEY (task_id, assignment_id)   REFERENCES assignments(task_id, id) ON DELETE CASCADE,
  FOREIGN KEY (task_id, checker_seat_id) REFERENCES seats(task_id, id)
);

CREATE TABLE IF NOT EXISTS review_verdicts (
  id                 TEXT PRIMARY KEY,
  task_id            TEXT NOT NULL,
  assignment_id      TEXT NOT NULL,
  checker_seat_id    TEXT NOT NULL,
  round              INTEGER NOT NULL,
  reviewed_sha       TEXT NOT NULL,
  verdict            TEXT NOT NULL CHECK (verdict IN ('approve','changes_requested')),
  blockers_json      TEXT NOT NULL DEFAULT '[]',
  suggestions_json   TEXT NOT NULL DEFAULT '[]',
  raw_blockers_count INTEGER,
  auto_demoted_count INTEGER NOT NULL DEFAULT 0,
  segment_id         TEXT,
  created_at         INTEGER NOT NULL,
  FOREIGN KEY (task_id, assignment_id)   REFERENCES assignments(task_id, id) ON DELETE CASCADE,
  FOREIGN KEY (task_id, checker_seat_id) REFERENCES seats(task_id, id)
);

CREATE TABLE IF NOT EXISTS approvals (
  id                TEXT PRIMARY KEY,
  task_id           TEXT NOT NULL,
  seat_id           TEXT NOT NULL,
  session_id        TEXT NOT NULL REFERENCES engine_sessions(id),
  backend           TEXT NOT NULL,
  native_request_id TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('command','file_change','mcp_tool','permission_escalation','other')),
  title             TEXT NOT NULL,
  command           TEXT,
  paths_json        TEXT NOT NULL DEFAULT '[]',
  cwd               TEXT,
  raw_input_json    TEXT,
  hard_gate         INTEGER NOT NULL DEFAULT 0,
  state             TEXT NOT NULL CHECK (state IN ('pending','approved','denied','expired','cancelled')),
  decided_by        TEXT CHECK (decided_by IN ('user','policy')),
  created_at        INTEGER NOT NULL,
  decided_at        INTEGER,
  FOREIGN KEY (task_id, seat_id) REFERENCES seats(task_id, id),
  CHECK (NOT (hard_gate = 1 AND decided_by = 'policy'))
);
CREATE INDEX IF NOT EXISTS approvals_pending ON approvals(state) WHERE state = 'pending';

CREATE TABLE IF NOT EXISTS quota_snapshots (
  backend      TEXT NOT NULL,
  grp          TEXT NOT NULL DEFAULT '',
  plan         TEXT,
  windows_json TEXT NOT NULL,
  provenance   TEXT NOT NULL,
  fetched_at   INTEGER NOT NULL,
  PRIMARY KEY (backend, grp, fetched_at)
);

CREATE TABLE IF NOT EXISTS model_context_windows (
  backend       TEXT NOT NULL,
  model_id      TEXT NOT NULL,
  window_tokens INTEGER NOT NULL CHECK (window_tokens > 0),
  source        TEXT NOT NULL CHECK (source IN ('usage','metadata')),
  observed_at   INTEGER NOT NULL,
  PRIMARY KEY (backend, model_id)
);

CREATE TABLE IF NOT EXISTS field_records (
  id                  TEXT PRIMARY KEY,
  candidate_id        TEXT NOT NULL REFERENCES talent_candidates(id),
  task_id             TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  seat_handle         TEXT NOT NULL,
  summary             TEXT NOT NULL,
  metrics_json        TEXT NOT NULL DEFAULT '{}',
  confirmed_by_user   INTEGER NOT NULL DEFAULT 0 CHECK (confirmed_by_user IN (0, 1)),
  status              TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','confirmed','ignored','revoked')),
  profile_key         TEXT,
  backend             TEXT,
  model_id            TEXT,
  effort              TEXT,
  role_category       TEXT,
  seat_id             TEXT,
  segment_id          TEXT,
  evaluator           TEXT,
  attribution_quality TEXT NOT NULL DEFAULT 'clean',
  confounders_json    TEXT NOT NULL DEFAULT '[]',
  task_label          TEXT,
  task_group_key      TEXT,
  project_hash        TEXT,
  dedupe_key          TEXT,
  batch_seq           INTEGER,
  decided_at          INTEGER,
  revoked_at          INTEGER,
  revoke_reason       TEXT,
  created_at          INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS field_records_dedupe ON field_records(dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS field_records_profile ON field_records(profile_key, status);
CREATE INDEX IF NOT EXISTS field_records_task ON field_records(task_id, status);

-- Full-text search (rebuildable). trigram for CJK; queries < 3 chars fall back to LIKE on a bounded scope.
CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
  task_id UNINDEXED, seq UNINDEXED, title, body, tokenize = 'trigram'
);

-- Workspace-private seat & shared project experiences (single source of truth).
CREATE TABLE IF NOT EXISTS workspace_experiences (
  id                 TEXT PRIMARY KEY,
  project_dir        TEXT NOT NULL,
  repo_key           TEXT,
  scope              TEXT NOT NULL CHECK (scope IN ('shared','seat')),
  seat_handle        TEXT,
  member_id          TEXT REFERENCES members(id),
  category           TEXT NOT NULL CHECK (category IN ('convention','pitfall','playbook','preference')),
  title              TEXT NOT NULL,
  detail             TEXT NOT NULL,
  paths_json         TEXT NOT NULL DEFAULT '[]',
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired')),
  pinned             INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  source_task_id     TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  source_seat_handle TEXT,
  source_model_id    TEXT,
  source_backend     TEXT,
  hit_count          INTEGER NOT NULL DEFAULT 0,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  CHECK ((scope = 'shared' AND seat_handle IS NULL AND member_id IS NULL) OR (scope = 'seat' AND seat_handle IS NOT NULL AND length(trim(seat_handle)) > 0))
);
CREATE INDEX IF NOT EXISTS workspace_exp_lookup
  ON workspace_experiences(project_dir, scope, member_id, status, pinned DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS workspace_exp_repo_key
  ON workspace_experiences(repo_key, scope, member_id, status, pinned DESC, updated_at DESC) WHERE repo_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS workspace_exp_member ON workspace_experiences(member_id, status) WHERE member_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS workspace_exp_source_task
  ON workspace_experiences(source_task_id, status) WHERE source_task_id IS NOT NULL;

-- Full-text search for workspace experiences (trigram for CJK; short tokens < 3 chars fall back to bounded LIKE).
CREATE VIRTUAL TABLE IF NOT EXISTS experience_fts USING fts5(
  entry_id UNINDEXED,
  project_dir UNINDEXED,
  title,
  detail,
  paths,
  tokenize = 'trigram'
);

-- Kernel-private undo log for experience mutations (keeps pre/post snapshots out of public board payloads).
CREATE TABLE IF NOT EXISTS experience_undo_log (
  task_id        TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  seq            INTEGER NOT NULL,
  entry_id       TEXT NOT NULL,
  project_dir    TEXT NOT NULL,
  actor_handle   TEXT NOT NULL,
  action         TEXT NOT NULL CHECK (action IN ('created','updated','expired')),
  before_json    TEXT,
  after_json     TEXT NOT NULL,
  before_version INTEGER NOT NULL DEFAULT 0,
  after_version  INTEGER NOT NULL DEFAULT 1,
  undone         INTEGER NOT NULL DEFAULT 0 CHECK (undone IN (0, 1)),
  undone_at      INTEGER,
  created_at     INTEGER NOT NULL,
  PRIMARY KEY (task_id, seq)
);

-- Monotonic per-entry version counter (prevents ABA overwrite on undo even when content matches).
CREATE TABLE IF NOT EXISTS experience_versions (
  entry_id TEXT PRIMARY KEY REFERENCES workspace_experiences(id) ON DELETE CASCADE,
  version  INTEGER NOT NULL DEFAULT 1
);

-- Per-workspace mirror generation state (coordinates cross-connection publish & self-healing).
CREATE TABLE IF NOT EXISTS experience_mirror_state (
  project_dir TEXT PRIMARY KEY,
  repo_key    TEXT,
  dirty_gen   INTEGER NOT NULL DEFAULT 0,
  synced_gen  INTEGER NOT NULL DEFAULT 0
);

-- Model résumé: which model (and effort) a seat actually ran between two switches; L1 records are attributed to a segment.
CREATE TABLE IF NOT EXISTS seat_model_segments (
  id            TEXT PRIMARY KEY,
  task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  seat_id       TEXT NOT NULL,
  backend       TEXT NOT NULL,
  model_id      TEXT NOT NULL,
  effort        TEXT,
  profile_key   TEXT NOT NULL,
  reason        TEXT NOT NULL CHECK (reason IN ('hire','switch')),
  output_tokens INTEGER NOT NULL DEFAULT 0,
  output_turns  INTEGER NOT NULL DEFAULT 0,
  started_at    INTEGER NOT NULL,
  ended_at      INTEGER
);
CREATE INDEX IF NOT EXISTS seat_model_segments_seat ON seat_model_segments(task_id, seat_id, started_at);

-- Actual turn execution spans (active work time); open spans (ended_at NULL) are ignored by metrics.
CREATE TABLE IF NOT EXISTS seat_turn_spans (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  seat_id    TEXT NOT NULL,
  segment_id TEXT,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER
);
CREATE INDEX IF NOT EXISTS seat_turn_spans_seat ON seat_turn_spans(task_id, seat_id, started_at);

-- L3 structured profile claims (current state) per profile_key = backend::canonicalModelId.
CREATE TABLE IF NOT EXISTS model_profile_claims (
  id                    TEXT PRIMARY KEY,
  profile_key           TEXT NOT NULL,
  kind                  TEXT NOT NULL CHECK (kind IN ('strengths','weaknesses','cautions','observations')),
  text                  TEXT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('observation','stable','archived')),
  evidence_json         TEXT NOT NULL DEFAULT '[]',
  last_evidence_at      INTEGER,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS model_profile_claims_key ON model_profile_claims(profile_key, status);

-- Immutable L3 snapshots; rollback restores a snapshot and appends a new revision.
CREATE TABLE IF NOT EXISTS model_profile_revisions (
  profile_key   TEXT NOT NULL,
  rev           INTEGER NOT NULL,
  actor         TEXT NOT NULL CHECK (actor IN ('user','lead','kernel')),
  note          TEXT NOT NULL DEFAULT '',
  task_id       TEXT,
  proposal_seq  INTEGER,
  snapshot_json TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (profile_key, rev)
);

-- Per-turn summary projection (one row per kernel turn). files_json is either
-- {"status":"observed","items":[...]} or {"status":"unavailable","reason":...}; never a guessed empty list.
CREATE TABLE IF NOT EXISTS turn_summaries (
  task_id          TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kernel_turn_id   TEXT NOT NULL,
  seat_id          TEXT NOT NULL,
  native_turn_id   TEXT,
  started_at       INTEGER NOT NULL,
  ended_at         INTEGER,
  duration_ms      INTEGER,
  stop_reason      TEXT CHECK (stop_reason IS NULL OR stop_reason IN ('end_turn','interrupted','max_tokens','refusal','error','quota_exhausted')),
  thought_ms       INTEGER NOT NULL DEFAULT 0,
  tools_json       TEXT NOT NULL DEFAULT '{}',
  failed_tools     INTEGER NOT NULL DEFAULT 0,
  files_json       TEXT NOT NULL,
  recalled_json    TEXT NOT NULL DEFAULT '[]',
  recorded_json    TEXT NOT NULL DEFAULT '[]',
  auto_approvals   INTEGER NOT NULL DEFAULT 0,
  trigger_seqs_json TEXT NOT NULL DEFAULT '[]',
  answer_seq       INTEGER,
  updated_at       INTEGER NOT NULL,
  PRIMARY KEY (task_id, kernel_turn_id),
  FOREIGN KEY (task_id, seat_id) REFERENCES seats(task_id, id)
);
CREATE INDEX IF NOT EXISTS turn_summaries_seat ON turn_summaries(task_id, seat_id, started_at);

-- Current plan per seat (replaces seat_plan system events on the board).
CREATE TABLE IF NOT EXISTS seat_plans (
  task_id       TEXT NOT NULL,
  seat_id       TEXT NOT NULL,
  steps_json    TEXT NOT NULL DEFAULT '[]',
  first_seen_at INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (task_id, seat_id),
  FOREIGN KEY (task_id, seat_id) REFERENCES seats(task_id, id) ON DELETE CASCADE
);

INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', '5');
