# SwarmIDE Agent & Engineering Map

SwarmIDE is a local macOS multi-model agent harness (`claude-code` / `codex` / `antigravity`).
For deep architecture, engine sandboxing, checkpoints, and invariants, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Commands

| Command | Purpose |
|---|---|
| `npm run verify` | Full gate (CI runs it on push/PR to `main`, `.github/workflows/verify.yml`): `typecheck` → `check:size` → `check:deadfiles` → `check:lint` → `check:format` → `test` (clean kernel build + kernel tests + desktop tests) → desktop `build` |
| `npm run typecheck` | Type-check all 3 workspaces (`shared`, `kernel`, `desktop`) |
| `npm test` | Run kernel (`node:test`, force-exit, 120 s default per-test timeout) and desktop (`vitest`) test suites; `npm run test --workspace=@swarmide/kernel -- <file-stem>` runs single kernel files |
| `npm run build` | Build `@swarmide/kernel` and `@swarmide/desktop` |
| `npm run check:size` | Fail any production `.ts`/`.tsx` file over 600 lines (`scripts/size-baseline.json` is empty: nothing is grandfathered) |
| `npm run check:deadfiles` | Verify zero orphaned files, unused exports and unused exported types via `knip --include files,exports,types`; fix a hit by dropping `export` (used only in its own file) or deleting the dead code |
| `npm run check:deadcode` | Full `knip` report (unused files, deps, exports) |
| `npm run check:lint` | oxlint ratchet (`.oxlintrc.json`: no explicit `any`, no empty blocks — a commented catch is fine); counts in `scripts/lint-baseline.json` may only shrink (`--tighten`) |
| `npm run lint` | Full raw oxlint report, including grandfathered violations |
| `npm run format` | Format `packages/`, `apps/`, `scripts/` sources with oxfmt (`.oxfmtrc.json`: print width 140; fixtures, spike scripts, vendored and generated code excluded) |
| `npm run check:format` | Fail if any in-scope source is not oxfmt-formatted |
| `npm run gen:codex` | Generate a temp Codex protocol snapshot for drift diffing |
| `npm run headless -- --prompt "…"` | Optional real-session run against the built kernel (see below); not part of `verify` |

### Real Kernel Session (optional)

`npm run headless` starts a real kernel in a throwaway data directory, creates one task, sends one message to the lead through the same RPC the desktop uses, and waits until the task settles (judged from state only: active turns, queued deliveries, attention items, open assignments, stop reasons). It calls the real local CLIs and **spends model quota**, so it is not a gate: `npm run verify` stays the required check.

Use it only when a change affects behaviour that fakes and replays cannot show — lead/member prompts, MCP tool visibility or receipts, adapter wiring, the assignment → review → merge flow end to end, or a bug reported from a live session. Skip it for pure UI, refactors, docs, or anything an existing test already covers.

```sh
npm run build --workspace=@swarmide/kernel   # the script runs dist/, so build first
npm run headless -- --prompt "只读：总结 README 的快速启动步骤" --timeout 300
npm run headless -- --project . --prompt-file /tmp/brief.md \
  --lead claude-code:sonnet:high --hire claude-code:claude-haiku-5-5 --timeout 900 --out /tmp/swarmide-run-out
```

- `--project <dir>` works on a fresh `git clone` of the repo (committed state only; uncommitted changes are not included); without it the task has no project directory.
- `--hire backend:model,…` disables every other model for hiring, which bounds cost (ids must match the backend's model list, e.g. `claude-code:claude-haiku-5-5`); `--permission` defaults to `auto_edit`; `--timeout` defaults to 900 s. `--help` lists all options.
- The prompt sent to the lead gets a `[运行时限]` line with the timeout and local deadline, so the lead can pace work against it.
- Output: `events.jsonl` (every RPC event) and `report.json` (outcome, lead answer, seats, turns, assignments, attention, metrics, notices, `harnessIssues` from `board_post(harnessIssue=true)`) in `--out` or the printed run directory. Exit codes: `0` completed · `1` failed · `2` needs user · `3` timeout (report includes who each open item is waiting for) · `64` usage error.
- The kernel data directory (database and copied CLI credentials) is deleted on exit unless `--keep-data`; never commit or share a kept data directory. The run never merges and never touches the app's own data directory.

## Architecture & Dependency Direction

```text
apps/desktop (Electron main + React renderer)
    │  MessagePort RPC only (NEVER import @swarmide/kernel)
    ▼
packages/shared (Pure contracts: task, seat, session, composer, assignment, talent, experience, norm-event;
                 contract v5: board/, views/, presentation.ts, rpc/)
    ▲  Zero Node built-ins, zero electron, zero kernel/desktop imports
    │
packages/kernel (Headless Node utilityProcess / stdio; single SQLite writer)
    ├─ app:          entry-{electron,stdio,run}.ts, kernel.ts, headless/
    ├─ transport:    rpc/{dispatcher,board-feed,schemas/*,handlers/*}.ts, mcp/{server,tools,registry,schema-normalize,schemas/*,shim}.ts
    ├─ orchestrator: coordinator.ts, projections/, gates.ts, seat-plans.ts;
    │                assignments/, checks/, mailbox/, roster/, sessions/, turns/
    ├─ domains:      experience/, talent/, worktree/, terminal/, metrics/
    ├─ adapters:     claude*.ts, codex*.ts, agy*.ts, magpie-quota.ts; ports: types.ts, approval-raw.ts
    └─ platform:     db/{database,schema.sql,store,*-repo}.ts, util/*, errors.ts
```

**Layering rules.** The map shows the intended kernel direction (app → transport → orchestrator / domains → db / adapters / util); it is not a full import ban (the orchestrator consumes `mcp/schemas` argument types and hosts the MCP server). The hard rules are these edges, enforced by `packages/kernel/test/architecture-boundaries.test.ts` unless noted:
- `packages/kernel` MUST NOT import `electron` or `@swarmide/desktop`; `apps/desktop` MUST NOT import `@swarmide/kernel`.
- `packages/shared` MUST stay runtime-agnostic (no `node:*`, no Node built-ins, no Electron).
- **Zero circular dependencies** across all production `.ts`/`.tsx` files in `shared` & `kernel` (value AND `import type` edges). Break cycles by extracting pure types/ports or leaf helpers into `util/` or `context.ts`.
- `packages/kernel/src/db/**` MUST NOT import `orchestrator/`, `experience/`, or `talent/` (compute keys in services or `util/`).
- `packages/kernel/src/{experience,talent}/**` MUST NOT import `orchestrator/`; `packages/kernel/src/orchestrator/**` MUST NOT import anything under `adapters/` except the port modules `adapters/types` and `adapters/approval-raw` (engine-neutral helpers live in `util/`, concrete behaviour is injected from `kernel.ts`), nor use `instanceof` on concrete adapters.
- Services MUST access SQLite through named repos on `Store` (`store.tasks`, `store.board`, `store.gates`, etc.) — no `bindDelegates`, no `kernelDb` access and no `db.prepare` outside `db/`, and no `UPDATE board_events` or `updateEventPayload` (`trg_board_events_immutable` also enforces append-only in SQLite).
- Desktop renderer code outside `store/` and `kernel/` (`App.tsx`, `components/**`, `lib/**`) MUST call typed `useSwarmControllers()` / store actions — zero direct kernel `client.call` / `client.on` access — and never subscribe to the whole store via `useSwarm()`; `store/` never imports `components/`, and `components/ui/` stays a leaf (enforced by `apps/desktop/src/renderer/store/desktopArchitecture.test.ts`).
- Any new runtime npm dependency in `packages/kernel/package.json` MUST be added to `KERNEL_BUNDLED_DEPS` in `scripts/install-mac.mjs` (enforced by `packages/kernel/test/dist-imports.test.ts`).

## Standard Operating Checklists

### 0. Add a New Kind of Information (board event, payload type, gate, notice)
Follow the「UI Contract」section below. In order:
1. Add the typed payload to the tagged union in `packages/shared/src/board/` (with `anchor`, `links`, `severity`).
2. Declare it in `packages/shared/src/presentation.ts` (`form`, anchor kind, severity, budget override if any) — the `satisfies Record<PresentationKey, …>` table fails to compile until you do.
3. Produce it in the kernel and update every projection it affects (`views/`), emitting after the transaction commits.
4. Add the matching entry to the desktop presentation registry (exhaustive; the compiler enforces it).
5. Tests: kernel produces it, projection is correct, desktop renders it, and changing `body` does not change classification.

### 1. Add an RPC Command or Event
1. Define request/response types in `packages/shared/src/rpc/commands.ts` / `rpc/events.ts` (`RpcCommands` / `RpcEvents`, re-exported by `rpc.ts`). Bump `CONTRACT_VERSION` in `packages/shared/src/rpc.ts` on any breaking change.
2. Add the matching Zod v4 boundary schema in `packages/kernel/src/rpc/schemas/` (checked by `ExactRpcSchemaMap`) and implement the domain handler in `packages/kernel/src/rpc/handlers/` (validated synchronously via `safeParse`).
3. Emit events **after** the SQLite transaction commits: `ctx.emit` inside `store.tx` is deferred to the outermost commit (dropped on rollback); register other post-commit side effects with `store.afterCommit`. Report assignment, attention and session changes from the owning repo via `StoreChange`. Test that incremental projections match a fresh snapshot after commit and stay silent on rollback.
4. Wire desktop callers via `apps/desktop/src/renderer/store/controllers/` or store actions. Subscribe to the fields rendered and test push updates without a follow-up snapshot fetch.

### 2. Add an MCP Tool
1. Declare name, description, Zod v4 schema and `auth` (`any` / `lead`) as a spec in `packages/kernel/src/mcp/schemas/`; add the handler to the exhaustive `McpHandlerMap` in `mcp/registry.ts` (its `args` type is `McpArgs<N>`, derived from the schema — never re-declare argument types); seat-specific visibility lives in `toolsForSeat` (`mcp/tools.ts`). Keep JSON Schema compact under `prompt-tool-budget.test.ts`.
2. Enforce DB-backed `seat.role` via registry authorization (`auth`) and tool visibility. The lead permission profile only affects the lead session.
3. Add permission negative-cases (worker / spoofed role / dismissed seat / cross-task) and happy-path tests in `packages/kernel/test/transport-registry.test.ts`.

### 3. Add a Gate Card / Decision Type
Also follow checklist 0 (presentation entry + desktop registry).
1. Register the payload contract in `packages/shared/src/board/` and add to `DECISION_GATE_KINDS` / `GateKind` in `board/gate-state.ts`.
2. Persist and resolve gate state atomically inside one `store.tx(...)` through `store.gates` (`gates` table — never `UPDATE board_events`), passing the gate status you read as `expectedStatus` to `store.gates.updatePayload`; the repo rejects a changed status with `conflict`.
3. Consume `attention` (`AttentionItem[]`) / `attention/updated` in `apps/desktop/src/renderer/components/` with concurrency-conflict refresh.

### 4. Change the Database Schema
1. Edit `packages/kernel/src/db/schema.sql` directly — `schema.sql` is the **single DDL source of truth**.
2. The current version is always frozen as `scripts/migrate/schema-v<N>.sql` (never edit it); migration scripts and their tests read only frozen DDL, never the live `schema.sql`.
   Bump `SCHEMA_VERSION` in `packages/kernel/src/db/database.ts` and `schema.sql` (`meta.schema_version`), then freeze the new DDL as `schema-v<N+1>.sql` — `architecture-boundaries.test.ts` fails while `schema.sql` differs from `schema-v<SCHEMA_VERSION>.sql`.
3. Put any required user-asset migration in a standalone offline script under `scripts/migrate/` with fixture tests — **never** in runtime startup code.
4. Confirm fresh `:memory:` `sqlite_master` matches `schema.sql` via `architecture-boundaries.test.ts`.

## UI Contract (Kernel → Desktop)

Contract v5 (`@swarmide/shared`) has four layers: **facts** (append-only board events with tagged-union payloads), **projections** (kernel-computed read models: task, turn summary, assignment timeline, attention, plans), **live** (`turn/item` stream, drafts, live probes such as merge preview) and **presentation** (per-type form / anchor / severity declarations). The timeline renders only three forms: message, process row, decision card.

- **No classification from text**: grouping, routing, importance and anchoring functions take `BoardEventMeta` (no `body`) or view types; `body` is display-only. Never add regex/string parsing of `body` to decide what something is.
- **Every payload is declared**: each payload type has an entry in `presentation.ts`; the desktop registry maps every `PresentationKey` exhaustively. Unclassified types do not compile, and `system` / `handoff` / `review_*` board writes whose type is not declared are rejected at runtime. `anchor` / `links` / `severity` are derived centrally on append (`packages/kernel/src/util/board-placement.ts`) from the declaration and typed ids — never hand-write them, and they are stripped from MCP `board_read`.
- **One projection per state**: `TaskSnapshot` fields are whitelisted (`TASK_SNAPSHOT_FIELDS`); no field may be a copy derived from another projection. The UI never recomputes what a projection provides.
- **Summaries in lists, details on demand**: `board/page` never carries turn `steps` or raw long logs (use `turn/steps` / detail RPCs). Payloads stay within `payloadBudgetFor(key)`; the board rejects over-budget writes, so move long evidence behind a detail RPC.
- **Turn identity**: turn-scoped data is keyed by `KernelTurnId`; live items and persisted items share `itemId`; pushes carry `eventSeq` and older ones are dropped.
- **Unknown beats wrong**: when a value cannot be observed reliably (e.g. lead turns in the user's workdir), report it as unavailable instead of `0` or a guess.
- **Board facts are for agents and audit**: pure display state does not go on the board (e.g. seat plans live in `seat_plans`); facts other flows depend on stay on the board and are hidden via presentation (e.g. `delivery_verification_started`).

## Hard Red Lines

- **No legacy compatibility in shared contracts**: `packages/shared` MUST NOT keep fields or variants only for old consumers; breaking changes bump `CONTRACT_VERSION` and move assets with an offline script.
- **No legacy compatibility in core runtime**: `database.ts` MUST NOT contain `ALTER TABLE`, startup column backfills, `KNOWN_LEGACY`, `LEGACY_PATCH_TABLES`, or read-path lazy backfills.
- **One checked write path per state machine**: assignment state only via `WorkflowRepo.updateAssignment`, delivery state via `BoardQueueRepo.setDeliveryState` (startup recovery: `markDeliveredUnknown`), seat runtime via `TaskSeatRepo.updateSeat`, gate state via `GateRepo.updatePayload(taskId, seq, expectedStatus, payload)` (status precondition in the UPDATE; mismatch → `conflict`); each checks the table in `util/{assignment,delivery,seat-runtime}-transitions.ts` and throws on an illegal move. Add a new edge to the table (with its writer) instead of bypassing it.
- **Keep runtime fault recovery**: NEVER delete crash delivery recovery (`unknown_outcome`), merge-intent startup reconciliation (`reconcileMergeIntentsOnStartup`), `ask_user` timeout handling, `pending_worktree_cleanups`, mirror dirty-generation retries, or `agy-home` `.migrated` permission protection.
- **Single-direction Markdown mirrors**: SQLite is the single source of truth; experience mirrors export one-way from DB. Read RPCs (`model/scorecards`, `experience/list`) must never mutate SQLite or parse disk files to backfill DB.
- **600-line file cap**: Production `.ts`/`.tsx` files MUST stay ≤ 600 lines (counted after `npm run format`). Split along responsibility seams; never add entries to `scripts/size-baseline.json`.
- **No blind casts / no secrets**: Validate external RPC/MCP/file inputs; never log or persist credentials, API keys, or local paths in global talent profiles. Never pass credentials (e.g. MCP seat tokens) in argv or in config JSON placed on a command line; write them to a 0600 file and pass its path.
- **Agent communication & MCP payload hygiene**: Mutating/decision MCP tools (`assign`, `resolve_decision`, `set_task_contract`, etc.) MUST return compact receipts without echoing large inputs (`brief`, full contracts, duplicate answers); `board_read` MUST NOT double-emit the same long body in both `body` and `payload` or leak UI-noise system events in default cursor pagination.
- **Resident prompt & tool schema budget**: Keep resident system prompts and MCP tool schemas lean and role/access-trimmed (`toolsForSeat`); `packages/kernel/test/prompt-tool-budget.test.ts` enforces a shrink-only ratchet across lead, write-member, and read-member roles: ceilings are the recorded measured sizes + 3% headroom; after trimming, lower the recorded numbers — never raise them.
- **Verification**: Always run `npm run verify` before submitting work. `npm install` wires `.githooks/pre-push` (typecheck, size, deadfiles, lint, format; bypass with `--no-verify`); CI runs the full gate.
