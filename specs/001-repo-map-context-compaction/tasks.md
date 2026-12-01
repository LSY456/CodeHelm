---

description: "Actionable task breakdown for Spec 001: 轻量代码库索引与长会话上下文自动压缩"
---

# Tasks: 轻量代码库索引与长会话上下文自动压缩

**Input**: Design documents from `/specs/001-repo-map-context-compaction/`

**Prerequisites**: [plan.md](./plan.md), [spec.md](./spec.md), [research.md](./research.md), [data-model.md](./data-model.md), [quickstart.md](./quickstart.md)

**Tests**: Required by `.specify/memory/constitution.md` Principle IV (every path/security/protocol/compaction change must include targeted Vitest tests and end-to-end smoke checks).

**Organization**: Tasks are grouped by User Story (`US1`, `US2`, `US3`) so each slice can be implemented and verified independently.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: Can run in parallel (different files, no dependencies)
- **[Story]**: User story label (`US1`, `US2`, `US3`)

## Phase 1: Foundational (Protocol & Context Contracts)

**Purpose**: Extend shared protocol types and `AgentContext` hooks without breaking backward compatibility.

- [x] T001 Extend `ModelConfig` in `shared/protocol.ts` with optional `repoMapEnabled?: boolean` and `compactionMode?: 'auto' | 'deterministic' | 'off'` (citing `data-model.md` `ModelConfig.repoMapEnabled`, `ModelConfig.compactionMode`) plus default constants `DEFAULT_REPO_MAP_ENABLED` and `DEFAULT_COMPACTION_MODE`.
- [x] T002 [P] Extend `AgentContext` in `src/daemon/agent.ts` with optional `getRepoMapSection?(prompt: string, attachmentPaths?: string[])` and `queryRepoMap?(subpath?: string, maxChars?: number)` returning `RepoMapSnapshot | undefined`.
- [x] T003 [P] Add `'repo_map'` to `READONLY_TOOL_NAMES` and update `PLAN_SYSTEM_APPENDIX` wording in `src/daemon/planMode.ts` so `repo_map` is available during Plan mode research.

**Checkpoint**: Shared types and context interfaces compile cleanly (`npm run typecheck`).

---

## Phase 2: User Story 1 - 轻量代码库索引与按需子目录地图 (Priority: P1) 🎯 MVP

**Goal**: Build zero-dependency incremental repository symbol indexing (`RepoMapIndex`), inject prompt-ranked Repo Map into real-agent system context, and expose read-only `repo_map` tool for subtree inspection.

**Independent Test**: Run `npm test -- src/daemon/repoMap.test.ts src/daemon/realAgent.test.ts` to verify multi-language symbol extraction, canonical path & ignore guards, incremental mtime/size cache hits, prompt relevance ranking, character budget truncation, and `repo_map` tool execution.

### Implementation for User Story 1

- [x] T004 [US1] Implement `src/daemon/repoMap.ts` with `RepoMapIndex`, multi-language top-level symbol extractors (`ts`, `js`, `py`, `go`, `rs`, `java`, `c`, `cs`, `md`), ignore directory filter, canonical `assertPathInsideAny` + `readTextCapped` guards, incremental `mtimeMs` + `size` cache, prompt-relevance ranking, and bounded formatting enforcing `data-model.md` `RepoFileEntry.absPath`, `RepoFileEntry.relPath`, `RepoFileEntry.mtimeMs`, `RepoFileEntry.size`, `RepoFileEntry.language`, `RepoFileEntry.symbols`, and `RepoMapSnapshot.section`, `RepoMapSnapshot.shownFiles`, `RepoMapSnapshot.omittedFiles`, `RepoMapSnapshot.truncated`.
- [x] T005 [US1] Register read-only tool definition `repo_map` (`path?`, `maxChars?`) in `src/daemon/tools.ts` and dispatch it via `ctx.queryRepoMap` in `src/daemon/realAgent.ts` (including Plan mode read-only dispatch).
- [x] T006 [US1] Wire per-workspace `RepoMapIndex` into `src/daemon/server.ts` (`AgentContext.getRepoMapSection` and `AgentContext.queryRepoMap`, respecting `conn.runtime.repoMapEnabled`) and inject `repoMap` into `baseSystem` in `src/daemon/realAgent.ts` with a structured `trajectory('system', ...)` record.
- [x] T007 [P] [US1] Create unit tests in `src/daemon/repoMap.test.ts` covering multi-language extraction, ignored directories, out-of-workspace symlink rejection, multi-root path disambiguation, incremental cache hits vs modified re-parse, prompt relevance ranking, character cap truncation, and empty workspace behavior.
- [x] T008 [US1] Add real-agent integration unit tests in `src/daemon/realAgent.test.ts` verifying automatic Repo Map injection into system prompt, trajectory logging, disabling when `repoMapEnabled=false`, and `repo_map` tool queries in both normal and Plan modes.

**Checkpoint**: User Story 1 passes `npm test -- src/daemon/repoMap.test.ts src/daemon/realAgent.test.ts` independently (MVP ready).

---

## Phase 3: User Story 2 - 长会话上下文结构化自动压缩 (Priority: P2)

**Goal**: Replace lossy sliding-window history dropping with structured working-memory compaction (deterministic local baseline + high-watermark semantic compaction with timeout fallback), credential redaction, and Plan→Execution carry-over.

**Independent Test**: Run `npm test -- src/daemon/contextCompaction.test.ts src/daemon/realAgent.test.ts` to verify fact preservation across evicted turns, `pinned` & tool-pair invariants, idempotent repeated compaction, secret redaction, semantic timeout fallback, and HTTP 413 deterministic recovery.

### Implementation for User Story 2

- [x] T009 [US2] Implement `src/daemon/contextCompaction.ts` with deterministic structured turn extractor (`compactMessagesDeterministic`), bounded summary merger (`MAX_COMPACTION_SUMMARY_CHARS = 2400`) enforcing `data-model.md` `CompactionSummary.inspectedFiles`, `CompactionSummary.fileChanges`, `CompactionSummary.commands`, `CompactionSummary.notes`, `CompactionSummary.rawText`, `redactSecrets` sanitization, proactive high-watermark (`80%`) semantic compaction with 10s timeout and deterministic fallback (`compactMessagesWithBudget`) producing `CompactionOutcome.messages`, `CompactionOutcome.mode`, `CompactionOutcome.fallback`, `CompactionOutcome.evictedUnits`, `CompactionOutcome.tokensBefore`, `CompactionOutcome.tokensAfter`, and `carryCompactionSummary` helper.
- [x] T010 [US2] Integrate `compactMessagesWithBudget` and `carryCompactionSummary` into `src/daemon/realAgent.ts` (`RealAgentConfig.compactionMode`, `sendModelRequest`, HTTP 413 deterministic-only recovery, Plan→Execution transition, and backward-compatible `applyTokenBudget` export).
- [x] T011 [P] [US2] Create unit tests in `src/daemon/contextCompaction.test.ts` covering deterministic extraction (files, patches, commands, notes), `pinned` message protection, `assistant + tool*` pair integrity, 10x repeated compaction idempotency and size bound, secret redaction (`sk-`, `ghp_`, `Bearer`, `password=`), semantic compaction success, timeout/error fallback to deterministic mode, and `off` mode behavior.
- [x] T012 [US2] Add end-to-end compaction tests in `src/daemon/realAgent.test.ts` covering high-watermark semantic compaction, deterministic fallback on summarizer failure, Plan→Execution summary carry-over, and HTTP 413 emergency deterministic compaction.

**Checkpoint**: User Stories 1 and 2 both pass all unit tests independently with zero regressions.

---

## Phase 4: User Story 3 - 索引与压缩的可观测性与可控开关 (Priority: P3)

**Goal**: Expose user settings for `repoMapEnabled` and `compactionMode` across VS Code manifest, `ConfigAccessor`, `DaemonManager`, and `DaemonServer`, and ensure trajectory observability and backward compatibility.

**Independent Test**: Run `npm test -- src/configAccessor.test.ts src/manifest.test.ts src/daemon/server.test.ts` to verify config defaults, validation/clamping, `initialize.model` forwarding, and trajectory observability.

### Implementation for User Story 3

- [x] T013 [P] [US3] Declare `codehelm.agent.repoMapEnabled` (boolean, default `true`) and `codehelm.agent.compactionMode` (enum `auto` / `deterministic` / `off`, default `auto`) in `package.json`.
- [x] T014 [US3] Wire `repoMapEnabled` and `compactionMode` through `src/configAccessor.ts`, `src/daemonManager.ts` (`initialize.model`), and `src/daemon/server.ts` (`ConnectionRuntime` -> `RealAgentConfig`).
- [x] T015 [P] [US3] Add config and manifest tests in `src/configAccessor.test.ts` verifying defaults, invalid `compactionMode` fallback to `'auto'`, and persistence.

**Checkpoint**: All 3 User Stories are independently functional and configurable.

---

## Phase 5: Polish, Smoke Verification & Documentation

**Purpose**: End-to-end daemon smoke assertions, documentation sync, and full quality gate verification.

- [x] T016 Extend `scripts/smoke.js` with real-daemon smoke assertions verifying Repo Map system trajectory emission on startup and non-regression of multi-turn sessions.
- [x] T017 [P] Update `PROTOCOL.md`, `README.md`, and `CHANGELOG.md` (`[Unreleased]`) to document optional `initialize.model.repoMapEnabled` / `compactionMode`, `repo_map` tool, Repo Map indexing, and structured context compaction.
- [x] T018 Run full verification suite (`npm run format`, `npm run check`, `npm run smoke:protocol`) and validate all criteria in `specs/001-repo-map-context-compaction/quickstart.md`.

---

## Dependencies & Execution Order

- **Phase 1 (Foundational)**: T001 → T002 / T003 (parallel) — blocks Phases 2–4.
- **Phase 2 (US1 - P1 MVP)**: T004 → T005 → T006 → T008; T007 can run in parallel with T005/T006 once T004 defines exports.
- **Phase 3 (US2 - P2)**: T009 → T010 → T012; T011 can run in parallel with T010 once T009 defines exports. Can be developed in parallel with Phase 2 up to `realAgent.ts` integration.
- **Phase 4 (US3 - P3)**: T013 (parallel) + T014 → T015.
- **Phase 5 (Polish)**: T016 + T017 (parallel) → T018 final gate.

## Implementation Strategy

1. **MVP First**: Complete Phase 1 + Phase 2 (US1 Repo Map) and verify `repoMap.test.ts` + `realAgent.test.ts` green.
2. **Core Stability**: Complete Phase 3 (US2 Context Compaction) and verify `contextCompaction.test.ts` + `realAgent.test.ts` green.
3. **Config & Full Gate**: Complete Phase 4 (US3 Config/Observability) + Phase 5 (Smoke & Docs), then run `npm run check` and `npm run smoke:protocol` to converge against `spec.md`.
