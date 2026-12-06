-- SwarmIDE kernel SQLite schema v2 (single unified schema; owner: kernel-eng).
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
  lifecycle             TEXT NOT NULL CHECK (lifecycle IN ('proposed','approved','provisioning','failed_provisioning','active','dismissed')),
  runtime               TEXT NOT NULL DEFAULT 'idle' CHECK (runtime IN ('idle','queued','running','awaiting_approval','quota_blocked','interrupted','failed')),
  candidate_id          TEXT REFERENCES talent_candidates(id),
  current_session_id    TEXT,
  last_read_seq         INTEGER,
  status_reason         TEXT,
  proposal_seq          INTEGER,
  roster_origin_seat_id TEXT,          -- hire seat generation defining workspace_members.source_seat_id
  frozen_reason         TEXT,          -- worktree write lock frozen (Codex orphan, D1)
  crash_count           INTEGER NOT NULL DEFAULT 0,
  created_at            INTEGER NOT NULL,
  dismissed_at          INTEGER,
  PRIMARY KEY (task_id, id),
  UNIQUE (id)
);
-- handle unique among non-dismissed seats of a task (dismissed handles may be reused by a re-hire)
CREATE UNIQUE INDEX IF NOT EXISTS seats_handle_live ON seats(task_id, handle) WHERE lifecycle <> 'dismissed';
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

-- Workspace roster: members shared by every unarchived session (task) of one project dir.
CREATE TABLE IF NOT EXISTS workspace_members (
  project_dir    TEXT NOT NULL,
  handle         TEXT NOT NULL,
  charter_json   TEXT NOT NULL,
  backend        TEXT NOT NULL,
  model_id       TEXT NOT NULL,
  effort         TEXT,
  permission     TEXT NOT NULL,
  access         TEXT NOT NULL,
  candidate_id   TEXT,
  checks_json    TEXT NOT NULL DEFAULT '[]',
  source_task_id TEXT NOT NULL,
  source_seat_id TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (project_dir, handle)
);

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
  rate_json           TEXT,
  cache_input_tokens  INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  pid                 INTEGER,
  created_at          INTEGER NOT NULL,
  closed_at           INTEGER,
  FOREIGN KEY (task_id, seat_id) REFERENCES seats(task_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS engine_sessions_native ON engine_sessions(backend, native_id) WHERE native_id IS NOT NULL;

-- Board: event-sourced log; seq is per task and monotonic.
-- Gate events (`kind = 'gate'`) are the single source of truth for staffing_proposal, ask_user, review_escalation, quota_blocked.
CREATE TABLE IF NOT EXISTS board_events (
  task_id            TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  seq                INTEGER NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN ('user_message','agent_message','handoff','review_request','review_verdict','approval','gate','system')),
  from_kind          TEXT NOT NULL CHECK (from_kind IN ('user','seat','kernel')),
  from_seat_id       TEXT,
  from_snapshot_json TEXT,       -- {handle, modelId, backend} at send time
  body               TEXT NOT NULL,
  refs_json          TEXT NOT NULL DEFAULT '[]',
  payload_json       TEXT,
  route_json         TEXT,       -- ComposerRoute for user messages
  client_message_id  TEXT,
  turn_id            TEXT,
  created_at         INTEGER NOT NULL,
  PRIMARY KEY (task_id, seq),
  FOREIGN KEY (task_id, from_seat_id) REFERENCES seats(task_id, id),
  CHECK ((from_kind = 'seat') = (from_seat_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS board_client_msg ON board_events(task_id, client_message_id) WHERE client_message_id IS NOT NULL;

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

CREATE TABLE IF NOT EXISTS assignments (
  id                TEXT PRIMARY KEY,
  task_id           TEXT NOT NULL,
  seat_id           TEXT NOT NULL,
  brief             TEXT NOT NULL,
  state             TEXT NOT NULL CHECK (state IN ('briefed','working','in_review','changes_requested','accepted','escalated','cancelled')),
  review_round      INTEGER NOT NULL DEFAULT 0,
  round_limit       INTEGER,         -- NULL = orchestrator default (maxReviewRounds)
  delivery_sha      TEXT,
  depends_on_json   TEXT,            -- reserved: AssignmentId[]
  auto_integrate    INTEGER CHECK (auto_integrate IS NULL OR auto_integrate IN (0, 1)), -- reserved: boolean (0/1/NULL)
  check_result_json TEXT,            -- reserved: AssignmentCheckResult | null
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
  id               TEXT PRIMARY KEY,
  task_id          TEXT NOT NULL,
  assignment_id    TEXT NOT NULL,
  checker_seat_id  TEXT NOT NULL,
  round            INTEGER NOT NULL,
  reviewed_sha     TEXT NOT NULL,
  verdict          TEXT NOT NULL CHECK (verdict IN ('approve','changes_requested')),
  blockers_json    TEXT NOT NULL DEFAULT '[]',
  suggestions_json TEXT NOT NULL DEFAULT '[]',
  created_at       INTEGER NOT NULL,
  FOREIGN KEY (task_id, assignment_id)   REFERENCES assignments(task_id, id) ON DELETE CASCADE,
  FOREIGN KEY (task_id, checker_seat_id) REFERENCES seats(task_id, id)
);

CREATE TABLE IF NOT EXISTS brainstorms (
  id          TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  topic       TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('open','revealed','cancelled')),
  created_at  INTEGER NOT NULL,
  revealed_at INTEGER,
  UNIQUE (task_id, id)
);

CREATE TABLE IF NOT EXISTS brainstorm_entries (
  brainstorm_id TEXT NOT NULL,
  task_id       TEXT NOT NULL,
  seat_id       TEXT NOT NULL,
  draft         TEXT,
  submitted_at  INTEGER,
  PRIMARY KEY (brainstorm_id, seat_id),
  FOREIGN KEY (task_id, brainstorm_id) REFERENCES brainstorms(task_id, id) ON DELETE CASCADE,
  FOREIGN KEY (task_id, seat_id)       REFERENCES seats(task_id, id)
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
  id                TEXT PRIMARY KEY,
  candidate_id      TEXT NOT NULL REFERENCES talent_candidates(id),
  task_id           TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  seat_handle       TEXT NOT NULL,
  summary           TEXT NOT NULL,
  metrics_json      TEXT NOT NULL DEFAULT '{}',
  confirmed_by_user INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL
);

-- Full-text search (rebuildable). trigram for CJK; queries < 3 chars fall back to LIKE on a bounded scope.
CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
  task_id UNINDEXED, seq UNINDEXED, title, body, tokenize = 'trigram'
);

-- Workspace-private seat & shared project experiences (additive on v2 schema; single source of truth).
CREATE TABLE IF NOT EXISTS workspace_experiences (
  id                 TEXT PRIMARY KEY,
  project_dir        TEXT NOT NULL,
  repo_key           TEXT,
  scope              TEXT NOT NULL CHECK (scope IN ('shared','seat')),
  seat_handle        TEXT,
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
  CHECK ((scope = 'shared' AND seat_handle IS NULL) OR (scope = 'seat' AND seat_handle IS NOT NULL AND length(trim(seat_handle)) > 0))
);
CREATE INDEX IF NOT EXISTS workspace_exp_lookup
  ON workspace_experiences(project_dir, scope, seat_handle, status, pinned DESC, updated_at DESC);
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

-- Model résumé (additive on v2). field_records / review_verdicts gain columns via idempotent ALTERs in database.ts.
-- Which model (and effort) a seat actually ran between two switches; L1 records are attributed to a segment.
CREATE TABLE IF NOT EXISTS seat_model_segments (
  id            TEXT PRIMARY KEY,
  task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  seat_id       TEXT NOT NULL,
  backend       TEXT NOT NULL,
  model_id      TEXT NOT NULL,
  effort        TEXT,
  profile_key   TEXT NOT NULL,
  reason        TEXT NOT NULL CHECK (reason IN ('hire','switch','legacy')),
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

INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', '2');
