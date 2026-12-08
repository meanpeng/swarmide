# SwarmIDE Agent & Engineering Map

SwarmIDE is a local macOS multi-model agent harness (`claude-code` / `codex` / `antigravity`).
For deep architecture, engine sandboxing, checkpoints, and invariants, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
For the completed architecture refactoring roadmap (P0 / P0.5 / P1 / P2), see [docs/REFACTOR_PLAN.md](docs/REFACTOR_PLAN.md).

## Commands

| Command | Purpose |
|---|---|
| `npm run verify` | Full gate: `typecheck` → `check:size` → `check:deadfiles` → `test` → `build` |
| `npm run typecheck` | Type-check all 3 workspaces (`shared`, `kernel`, `desktop`) |
| `npm test` | Run kernel (`node:test`) and desktop (`vitest`) test suites |
| `npm run build` | Build `@swarmide/kernel` and `@swarmide/desktop` |
| `npm run check:size` | Enforce 600-line production file ratchet (`scripts/size-baseline.json`) |
| `npm run check:deadfiles` | Verify zero orphaned files via `knip --include files` |
| `npm run check:deadcode` | Full `knip` report (unused files, deps, exports) |
| `npm run gen:codex` | Generate a temp Codex protocol snapshot for drift diffing |
| `scripts/migrate/schema-v*.sql` | Frozen historical DDL (never edit). Schema v6 starts with an empty database |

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
    ├─ app:          entry-electron.ts, entry-stdio.ts, kernel.ts
    ├─ transport:    rpc/{dispatcher,schemas/*,handlers/*}.ts, mcp/{server,tools,registry,schema-normalize,schemas/*,shim}.ts
    ├─ orchestrator: coordinator.ts, projection-publisher.ts, gates.ts, seat-plans.ts;
    │                assignments/, checks/, mailbox/, roster/, sessions/, turns/
    ├─ domains:      experience/, talent/, roster/, worktree/, terminal/, metrics/
    ├─ adapters:     adapters/{claude,codex,agy,agy-home,types}.ts
    └─ platform:     db/{database,schema.sql,store,gate-repo,*-repo}.ts, util/{disposable,*}.ts, errors.ts
```

**Strict layering rules (enforced mechanically by `packages/kernel/test/architecture-boundaries.test.ts`)**:
- `packages/kernel` MUST NOT import `electron` or `@swarmide/desktop`; `apps/desktop` MUST NOT import `@swarmide/kernel`.
- `packages/shared` MUST stay runtime-agnostic (no `node:*`, no Node built-ins, no Electron).
- **Zero circular dependencies** across all production `.ts`/`.tsx` files in `shared` & `kernel` (value AND `import type` edges).
- `packages/kernel/src/db/**` MUST NOT import `orchestrator/`, `experience/`, or `talent/` (compute keys in services or `util/`).
- `packages/kernel/src/{experience,talent}/**` MUST NOT import `orchestrator/`; `packages/kernel/src/orchestrator/**` MUST NOT import concrete adapter implementations or use `instanceof` on adapters.
- Services MUST access SQLite through named repos on `Store` (`store.tasks`, `store.board`, `store.gates`, etc.) — no `bindDelegates`, no direct `kernelDb.(get|all|run)` / `db.prepare` outside `db/`, and no `UPDATE board_events` (`trg_board_events_immutable` enforces append-only).
- Desktop components under `apps/desktop/src/renderer/components/**` MUST call typed `useSwarmControllers()` / store actions — zero direct string `.call(` RPC invocations.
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
1. Define request/response types in `packages/shared/src/rpc.ts` (`RpcCommands` / `RpcEvents`). Bump `CONTRACT_VERSION` on any breaking change.
2. Add the matching Zod v4 boundary schema in `packages/kernel/src/rpc/schemas/` (checked by `ExactRpcSchemaMap`) and implement the domain handler in `packages/kernel/src/rpc/handlers/` (validated synchronously via `safeParse`).
3. Emit events **after** the SQLite transaction commits; `ProjectionPublisher` handles batched incremental projections automatically.
4. Wire desktop callers via `apps/desktop/src/renderer/store/controllers/` or store actions and add unit/integration tests.

### 2. Add an MCP Tool
1. Declare name, description, Zod v4 schema, `auth` (`any` / `lead` / `leadFullAccess`), visibility rule, and handler together in `packages/kernel/src/mcp/schemas/` + `mcp/registry.ts` (keep JSON Schema compact under `prompt-tool-budget.test.ts`).
2. Enforce DB-backed `seat.role` / `full_access` checks via registry `auth`; never trust caller claims alone.
3. Add permission negative-cases (worker / spoofed role / non-full-access lead / dismissed seat / cross-task) and happy-path tests in `packages/kernel/test/transport-registry.test.ts`.

### 3. Add a Gate Card / Decision Type
Also follow checklist 0 (presentation entry + desktop registry).
1. Register the payload contract in `packages/shared/src/board/` (or `talent.ts`) and add to `DECISION_GATE_KINDS` / `GateKind` in `board/gate-state.ts`.
2. Persist and resolve gate state atomically inside one `store.tx(...)` through `store.gates` (`gates` table — never `UPDATE board_events`), verifying `status === 'pending'` and optimistic preconditions before mutating.
3. Consume `pendingGateViews` / `gate/updated` in `apps/desktop/src/renderer/components/` with concurrency-conflict refresh.

### 4. Change the Database Schema
1. Edit `packages/kernel/src/db/schema.sql` directly — `schema.sql` is the **single DDL source of truth**.
2. Before editing, freeze the current DDL as `scripts/migrate/schema-v<N>.sql`; migration scripts and their tests read only frozen DDL, never the live `schema.sql`.
   Then bump `SCHEMA_VERSION` in `packages/kernel/src/db/database.ts` and `schema.sql` (`meta.schema_version`).
3. Put any required user-asset migration in a standalone offline script under `scripts/migrate/` with fixture tests — **never** in runtime startup code.
4. Confirm fresh `:memory:` `sqlite_master` matches `schema.sql` via `architecture-boundaries.test.ts`.

## UI Contract (Kernel → Desktop)

Contract v5 (`@swarmide/shared`, design: [docs/proposals/2026-12-ui-contract-v5.md](docs/proposals/2026-12-ui-contract-v5.md)) has four layers: **facts** (append-only board events with tagged-union payloads), **projections** (kernel-computed read models: task, turn summary, assignment timeline, attention, plans), **live** (`turn/item` stream, drafts, live probes such as merge preview) and **presentation** (per-type form / anchor / severity declarations). The timeline renders only three forms: message, process row, decision card.

- **No classification from text**: grouping, routing, importance and anchoring functions take `BoardEventMeta` (no `body`) or view types; `body` is display-only. Never add regex/string parsing of `body` to decide what something is.
- **Every payload is declared**: each payload type has an entry in `presentation.ts`; the desktop registry maps every `PresentationKey` exhaustively. Unclassified types do not compile, and `system` / `handoff` / `review_*` board writes whose type is not declared are rejected at runtime. `anchor` / `links` / `severity` are derived centrally on append (`packages/kernel/src/util/placement.ts`) from the declaration and typed ids — never hand-write them, and they are stripped from MCP `board_read`.
- **One projection per state**: `TaskSnapshot` fields are whitelisted (`TASK_SNAPSHOT_FIELDS`); no field may be a copy derived from another projection. The UI never recomputes what a projection provides.
- **Summaries in lists, details on demand**: `board/page` never carries turn `steps` or raw long logs (use `turn/steps` / detail RPCs). Payloads stay within `payloadBudgetFor(key)`; the board rejects over-budget writes, so move long evidence behind a detail RPC.
- **Turn identity**: turn-scoped data is keyed by `KernelTurnId`; live items and persisted items share `itemId`; pushes carry `eventSeq` and older ones are dropped.
- **Unknown beats wrong**: when a value cannot be observed reliably (e.g. lead turns in the user's workdir), report it as unavailable instead of `0` or a guess.
- **Board facts are for agents and audit**: pure display state does not go on the board (e.g. seat plans live in `seat_plans`); facts other flows depend on stay on the board and are hidden via presentation (e.g. `delivery_check_prepared`).

## Hard Red Lines

- **No legacy compatibility in shared contracts**: `packages/shared` MUST NOT keep fields or variants only for old consumers; breaking changes bump `CONTRACT_VERSION` and move assets with an offline script.
- **No legacy compatibility in core runtime**: `database.ts` MUST NOT contain `ALTER TABLE`, startup column backfills, `KNOWN_LEGACY`, `LEGACY_PATCH_TABLES`, or read-path lazy backfills.
- **Keep runtime fault recovery**: NEVER delete crash delivery recovery (`unknown_outcome`), `ask_user` timeout handling, `pending_worktree_cleanups`, mirror dirty-generation retries, or `agy-home` `.migrated` permission protection.
- **Single-direction Markdown mirrors**: SQLite is the single source of truth; experience mirrors export one-way from DB. Read RPCs (`model/scorecards`, `experience/list`) must never mutate SQLite or parse disk files to backfill DB.
- **600-line file size ratchet**: New production `.ts`/`.tsx` files MUST stay ≤ 600 lines. Existing files in `scripts/size-baseline.json` may only shrink (`node scripts/check-size.mjs --tighten`), never grow.
- **Zero circular imports**: Break cycles by extracting pure types/ports or leaf helpers into `util/` or `context.ts`.
- **No blind casts / no secrets**: Validate external RPC/MCP/file inputs; never log or persist credentials, API keys, or local paths in global talent profiles.
- **Agent communication & MCP payload hygiene**: Mutating/decision MCP tools (`assign`, `resolve_decision`, `set_task_contract`, etc.) MUST return compact receipts without echoing large inputs (`brief`, full contracts, duplicate answers); `board_read` MUST NOT double-emit the same long body in both `body` and `payload` or leak UI-noise system events in default cursor pagination.
- **Resident prompt & tool schema budget**: Keep resident system prompts and MCP tool schemas lean and role/access-trimmed (`toolsForSeat`); `packages/kernel/test/prompt-tool-budget.test.ts` enforces strict ceilings across lead, write-member, and read-member roles (shrink-only, never bloat).
- **Verification**: Always run `npm run verify` before submitting work.
