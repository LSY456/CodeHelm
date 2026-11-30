# Feature Specification: Git Worktree 任务隔离与安全合并

**Feature Branch**: `feat/v1.2-git-worktree`

**Created**: 2026-11-29

**Status**: Draft

**Input**: User description: "阶段 1 Daemon 内核升级 002：Git Worktree 任务隔离：为高风险重构创建独立 Worktree 与临时分支执行改动和验证，审查通过后合并回主工作区并清理"

## User Scenarios & Testing *(mandatory)*

### User Story 1 - 创建隔离 Worktree 会话并在独立工作树中执行 (Priority: P1)

开发者在准备发起跨文件高风险重构或希望与当前主分支工作区并发互不干扰时，开启「隔离」模式创建或发起会话。Daemon 基于主工作区当前 `HEAD` 创建一个独立 Git Worktree（落于主工作区 `.codehelm/worktrees/<safeSessionId>/`）与临时分支（`codehelm/wt-<shortId>`）。该隔离会话内的全部只读/写入工具（`read_file`、`write_file`、`apply_patch`、`list_dir`、`grep`、`glob`、`repo_map`）、命令沙箱（`bash_execute`）及补丁审查 Diff 均严格锚定于隔离工作树目录内，而主工作区磁盘文件与 `git status` 保持完全不动；同时，会话的审计轨迹仍持久化至主工作区 `.codehelm/trajectory/<sessionId>.jsonl`，确保后续销毁工作树后审计记录不丢失。

**Why this priority**: 隔离执行底座是高风险重构与后续多任务并行的前提。若会话创建与运行期无法在文件系统和命令沙箱两层彻底隔离开主工作区，任何合并、差异审阅和孤儿清理都失去安全前提；该能力本身也可作为只读+安全沙箱试验场独立交付价值。

**Independent Test**: 在包含已提交 Git 仓库的临时目录中，通过 `session.create({ worktree: true })` 创建隔离会话并执行多文件修改补丁与验证命令，验证隔离工作树文件已更新而主工作区文件与 `git status` 零变化、主工作区未保存脏文档覆盖层不污染隔离工作树、非法或非 Git 仓库前置条件均按 fail-closed 拒绝且无残余目录。

**Acceptance Scenarios**:

1. **Given** 主工作区是一个存在至少一个 `HEAD` 提交的 Git 仓库（`workspaceRoot` 即仓库根目录），**When** 客户端调用 `session.create({ worktree: true })`，**Then** Daemon 基于当前 `HEAD` 创建独立工作树 `<workspaceRoot>/.codehelm/worktrees/<safeSessionId>/` 与临时分支 `codehelm/wt-<shortId>`，写入持久化注册表并返回 `WorktreeInfo`。
2. **Given** 一个已绑定 `WorktreeInfo` 的隔离会话正在运行，**When** Agent 执行文件读取、补丁写入、代码库索引（`repo_map`）、快照回滚或通过 `bash_execute` 运行测试与构建命令，**Then** 所有路径解析、命令工作目录与操作系统级沙箱（如 Linux `bwrap`）均严格限定在工作树目录内，主工作区文件内容与 Git 工作区状态保持零变化。
3. **Given** 主工作区在编辑器中存在未保存的脏文档覆盖层，**When** 隔离会话读取同名相对路径或完整工作树内路径的文件，**Then** Daemon 从工作树磁盘读取真实内容，不受主工作区脏缓冲污染。
4. **Given** 目标路径不是 Git 仓库、属于尚无 `HEAD` 提交的空仓库、`workspaceRoot` 不是 Git 仓库根目录、连接声明了不覆盖主根的收紧型 `allowedDirs`，或活跃 Worktree 数已达并发上限（5 个），**When** 客户端请求创建隔离会话，**Then** Daemon 按 fail-closed 明确拒绝并返回结构化错误，不创建残余工作树目录或分支。

---

### User Story 2 - 审阅隔离改动并安全合并回主工作区 (Priority: P2)

隔离会话完成任务且处于空闲（`idle`）状态后，开发者无需切出控制界面即可审阅隔离分支上的全部变更：调用 `worktree.diff` 获取相对基准提交 `baseCommit` 的文件变更清单（新增、修改、删除、重命名、未跟踪文件与增删行数统计）以及有界统一 Diff 文本。审阅确认无误后，开发者调用 `worktree.merge`（默认 `strategy: 'squash'` 合并为工作区待提交改动，亦可选 `'merge'` 生成 `--no-ff` 合并提交）安全合回主工作区。合并前系统必须核对主工作区无编辑器未保存脏文档且工作区干净；若存在冲突则立即原子回退主工作区并完整保留隔离工作树，绝不丢失改动或污染用户工作区。

**Why this priority**: 只有安全回流闭环打通，隔离工作树才真正成为日常高风险重构的生产力工具，而不是“改完还要用户手动去命令行 cherry-pick 或对比分支”的半成品。

**Independent Test**: 在隔离工作树中修改并新增文件（含未跟踪文件），分别测试 `worktree.diff` 清单与字节截断、主工作区存在未保存脏文档或未提交改动时 `worktree.merge` 被拒绝、无冲突时 `squash` 与 `merge` 成功回流并清理，以及制造三方冲突时合并原子回退主工作区并将工作树标记为 `conflict`。

**Acceptance Scenarios**:

1. **Given** 隔离会话处于 `idle` 状态且工作树内存在已修改、删除或新建的未跟踪文件，**When** 客户端调用 `worktree.diff`，**Then** 系统返回相对 `baseCommit` 的规范化 `files` 清单、总增删行数与受上限保护的统一 Diff 内容。
2. **Given** 隔离会话处于 `idle` 状态、主工作区既无编辑器脏文档也无未提交 Git 改动且无文本冲突，**When** 客户端调用 `worktree.merge`（默认 `squash` 或指定 `merge`），**Then** 隔离改动准确合入主工作区；在默认 `cleanup !== false` 下自动删除工作树目录与临时分支，更新注册表并写入系统审计轨迹。
3. **Given** 会话仍处于运行或等待人工审批/补丁/计划的挂起态，或主工作区存在编辑器未保存脏文档或未提交 Git 改动，**When** 客户端调用 `worktree.merge`，**Then** Daemon 拒绝执行合并（会话忙返回 `Busy`，工作区不洁返回冲突文件清单 `dirtyFiles`），主工作区与隔离工作树均保持原样。
4. **Given** 主工作区同一文件已向前提交了与工作树冲突的新修改，**When** 客户端调用 `worktree.merge`，**Then** Daemon 立即通过 `git reset --merge` / `git merge --abort` 原子回退主工作区使工作区保持干净，工作树状态更新为 `conflict` 且改动 100% 保留，并返回冲突文件清单 `conflictFiles`。

---

### User Story 3 - 丢弃隔离、崩溃孤儿恢复与前端交互控制 (Priority: P3)

当开发者对隔离分支的方案不满意时，可一键调用 `worktree.discard` 彻底清理工作树目录与临时分支；当 Daemon 进程意外重启或异常退出留下未清理的工作树时，重启后的 `worktree.list` 通过持久化注册表与 `git worktree list --porcelain` 对账识别出孤儿工作树（状态标记为 `orphaned`），供用户继续查看 Diff、合并或清理。同时在 VS Code 面板中提供清晰的「隔离」开关、会话 Worktree 状态条（查看改动 / 合并回主分支 / 丢弃隔离）以及默认开关配置 `codehelm.agent.worktreeDefault`。

**Why this priority**: 生产级工程能力需要善后与可视化控制：失败实验必须能一键无痕清理，崩溃后残留目录必须可发现可恢复，用户也需要直观的 UI 入口而非只能靠手工 JSON-RPC 调试。

**Independent Test**: 模拟进程重启（重新实例化 `WorktreeManager` 读取磁盘 `registry.json` 并对比 `git worktree list --porcelain`），验证孤儿条目被准确标出并支持 `worktree.diff` / `worktree.discard` 清理至零残留；同时在 Webview 单测中验证「隔离」开关、状态条与按钮派发协议动作。

**Acceptance Scenarios**:

1. **Given** 存在一个 `idle` 的隔离会话，**When** 客户端调用 `worktree.discard`，**Then** Daemon 删除工作树目录与临时分支 `codehelm/wt-*`（主工作区零改动），并写入轨迹。
2. **Given** Daemon 在隔离工作树仍存在时异常退出并重启，**When** 新 Daemon 启动后客户端调用 `worktree.list`，**Then** 原活跃记录在新进程中标记为 `orphaned` 并保持可见，用户可继续查看差异、合并或调用 `worktree.discard` 彻底清理。
3. **Given** 用户打开 VS Code 侧边栏面板，**When** 点击输入框「隔离」开关或新会话使用默认配置 `codehelm.agent.worktreeDefault`，**Then** 新建会话携带 `worktree: true`，面板显示工作树分支与审阅/合并/丢弃操作条。

### Edge Cases

- 工作树创建期间若任意步骤（`git worktree add` 或注册表写盘）失败：必须执行补偿回滚清理已创建目录与临时分支，绝不留下半成品工作树。
- 隔离会话尚处于 `running` 或 `pending_*` 挂起状态时触发 `worktree.merge` 或 `worktree.discard`：一律返回 `Busy`（`-32009`）拒绝破坏正在执行的环境。
- `worktree` 内部存在仅工作区修改、未提交也未暂存或新建未跟踪文件：无论 `worktree.diff` 还是 `worktree.merge` 都必须纳入覆盖（通过工作树内临时暂存或树内临时提交），不能只对比已提交历史导致漏掉 AI 刚改好的内容。
- 仓库尚未设置本地或全局 `git config user.name` / `user.email`（常见于 CI 或全新容器）：工作树内创建汇总/合并提交时通过单次 `-c user.name=CodeHelm -c user.email=codehelm@local` 注入作者信息，绝不改写用户全局或仓库 `.git/config`。
- `file.read` 客户端请求查看 `worktree.diff` 中涉及的工作树绝对路径文件：Daemon 需校验路径严格落在合法隔离工作树根内才放行读取，绝不开放任意外部路径。
- 主工作区或子进程命令试图传入恶意引用名或路径参数：所有 Git 调用一律通过无 shell 参数数组传递并用 `--` 隔离路径与分支名参数，分支前缀固定为内部生成的 `codehelm/wt-*`，拒绝任何用户可控原始参数注入。
- 存在活跃/冲突/孤儿工作树绑定的会话在空闲回收（`SessionManager.prune`）时：只要其工作树尚未完成清理或仍绑定活跃状态，不得静默丢失其工作树关联信息，仍可通过 `worktree.list` 追踪处理。

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: System MUST support creating an isolated Git Worktree session on demand (`session.create({ worktree: true })`), checking out a dedicated branch (`codehelm/wt-<shortId>`) from current `HEAD` into `<workspaceRoot>/.codehelm/worktrees/<safeSessionId>/`, and returning a `WorktreeInfo` descriptor.
- **FR-002**: System MUST fail closed on invalid Worktree preconditions: non-Git directory, empty repository with no `HEAD`, `workspaceRoot` not equal to repository top-level root, multi-root workspace ambiguity unless single-root top-level matches, connection `allowedDirs` restricting subpaths inside the workspace, or active worktree count exceeding `MAX_ACTIVE_WORKTREES` (5), leaving zero leftover directories or branches on failure.
- **FR-003**: System MUST confine all agent tool path resolution (`resolveTarget`, `readFile`, `write_file`, `apply_patch`, `repo_map`, snapshot rollback), command execution `cwd`, and OS-level command sandbox (`ProcessSandbox` / `BwrapSandbox`) within the session's active worktree directory, while keeping `.codehelm/trajectory/` audit writes anchored in the primary workspace `.codehelm/` and preventing primary-workspace editor dirty buffers from leaking into isolated reads.
- **FR-004**: System MUST also allow `file.read` RPC calls to inspect files strictly inside a registered session worktree path while preserving existing canonical boundary checks for all other paths.
- **FR-005**: System MUST expose `worktree.diff` to compute changes relative to `baseCommit` (covering modified, added, deleted, renamed, and untracked files, line stats, and bounded unified diff with explicit truncation flag).
- **FR-006**: System MUST expose `worktree.merge` supporting `strategy: 'squash'` (default) and `'merge'`, performing mandatory fail-closed preflight checks before touching the primary workspace: session must not be active/pending (`Busy`), primary workspace must have zero editor dirty buffers for target workspace files, and primary workspace `git status` must be clean (no uncommitted/untracked conflicts).
- **FR-007**: System MUST guarantee atomic conflict safety during `worktree.merge`: if merging triggers conflicts, immediately abort/reset the primary workspace back to clean pre-merge state, mark the worktree status as `'conflict'`, preserve all worktree edits untouched, and return structured `conflictFiles`; upon clean merge, remove the worktree directory and temporary branch by default (`cleanup !== false`).
- **FR-008**: System MUST expose `worktree.discard` to refuse discarding busy sessions (`Busy`) and cleanly remove idle/conflict/orphaned worktree directories, prune Git worktree metadata, and delete temporary `codehelm/wt-*` branches.
- **FR-009**: System MUST persist worktree state atomically under `<workspaceRoot>/.codehelm/worktrees/registry.json` with restrictive permissions (`0700`/`0600` and Windows DACL hardening) and reconcile with `git worktree list --porcelain` on `worktree.list` so worktrees left behind after daemon crash or restart are surfaced as `'orphaned'` and remain reviewable, mergeable, or discardable.
- **FR-010**: System MUST invoke all `git` subprocesses exclusively via argument-array `execFile('git', ..., { shell: false })` with explicit `--` argument separators, bounded timeouts and buffers, zero shell interpolation, and strict session/branch name sanitization.
- **FR-011**: System MUST extend JSON-RPC protocol `1.0` in a strictly backward-compatible manner (`InitializeResult.capabilities.worktree?: boolean`, `METHODS.WorktreeList`, `METHODS.WorktreeDiff`, `METHODS.WorktreeMerge`, `METHODS.WorktreeDiscard`, and optional `worktree` fields on `session.create` / `session.resume`), while emitting structured system trajectory events on worktree creation, merge, conflict, and discard.
- **FR-012**: System MUST expose a user setting `codehelm.agent.worktreeDefault` (boolean, default `false`) and VS Code Webview UI controls (an isolation mode toggle on new sessions plus a worktree status/action bar to view diff, merge back, or discard) without requiring any new runtime npm dependencies.

### Key Entities

- **WorktreeInfo**: Represents one isolated Git Worktree binding, storing `sessionId`, canonical `path`, `branch` (`codehelm/wt-*`), `baseBranch`, `baseCommit`, `status` (`active | conflict | merged | discarded | orphaned`), `createdAt`, `updatedAt`, and optional `mergedCommitSha`.
- **WorktreeFileChange**: Represents one changed path relative to `baseCommit`, capturing `path`, `status` (`added | modified | deleted | renamed | untracked`), `additions`, `deletions`, and optional `oldPath`.
- **WorktreeDiffResult**: Represents the bounded diff report returned by `worktree.diff`, holding `sessionId`, `branch`, `baseCommit`, `files`, `diff`, `truncated`, `totalAdditions`, and `totalDeletions`.
- **WorktreeMergeResult**: Represents the outcome of `worktree.merge`, reporting `ok`, `strategy`, `mergedFiles`, `conflictFiles`, `dirtyFiles`, `cleanedUp`, optional `commitSha`, and human-readable `message`.
- **WorktreeDiscardResult**: Represents the cleanup result of `worktree.discard`, reporting `ok`, `removedPath`, `removedBranch`, and `message`.
- **WorktreeRegistry**: Persisted JSON state at `.codehelm/worktrees/registry.json` (`version: 1`, `entries: Record<string, WorktreeInfo>`) enabling crash recovery and orphan detection.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: In real temporary Git repository end-to-end tests, an isolated session can apply multi-file patches and execute shell commands inside the worktree while primary workspace file contents and `git status` remain 100% untouched.
- **SC-002**: Merge preflight blocks 100% of attempts when primary workspace has unsaved editor dirty files or uncommitted Git changes; on simulated three-way merge conflicts, the primary workspace returns atomically to its exact pre-merge clean state while 100% of worktree edits remain intact under `'conflict'` status.
- **SC-003**: Across simulated daemon restarts, `worktree.list` accurately detects 100% of surviving worktrees as `'orphaned'` and supports complete `worktree.discard` cleanup with zero remaining `.codehelm/worktrees/<id>` directories and zero leftover `codehelm/wt-*` branches.
- **SC-004**: Security tests verify that 100% of Git operations execute without a shell (`shell: false`), reject invalid/traversal session identifiers, and reject path escapes outside the isolated worktree.
- **SC-005**: Zero new runtime npm dependencies are added; full `npm run check` (`check:workflows`, `format:check`, `lint`, `typecheck`, `typecheck:web`, `build`, `vitest`, `smoke`, `check:package`) and `npm run smoke:protocol` pass with VSIX size within guard limits (`<= 320 KB`) and full backward compatibility for existing clients and `examples/python-daemon/codehelm_daemon.py`.

## Assumptions

- Host workstation has standard `git` (>= 2.15) available on `PATH` when the user opts into `worktree: true`; non-Git workspaces or environments lacking `git` gracefully fail closed at `session.create({ worktree: true })` without affecting normal non-worktree sessions.
- CodeHelm v1.2 targets single-repository isolation first: multi-root workspaces (`workspaceRoots.length > 1`) or `workspaceRoot` pointed at a subdirectory inside a monorepo fail closed with a clear message in Spec 002 rather than guessing which root to branch.
- Existing `protocolVersion` stays `'1.0'`; all new Worktree RPC methods and `initialize.capabilities.worktree` remain strictly optional so older clients and Python reference daemon continue working unchanged.
