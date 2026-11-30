---
description: "Spec 002 可执行任务清单：Git Worktree 任务隔离与安全合并"
---

# 任务清单：Git Worktree 任务隔离与安全合并

**输入目录**: `/specs/002-git-worktree-isolation/`

**前置文档**: [plan.md](./plan.md)、[spec.md](./spec.md)、[research.md](./research.md)、[data-model.md](./data-model.md)、[quickstart.md](./quickstart.md)

**测试纪律**: 遵循 `.specify/memory/constitution.md` 第 IV 原则，所有涉及路径边界、Git 子进程执行、脏缓冲拦截、冲突回退与协议契约的改动都必须配备定向 Vitest 单测（使用真实临时 Git 仓库）并最终通过 `npm run check` 与 `npm run smoke:protocol`。

**组织方式**: 任务按阶段与用户故事（`US1`、`US2`、`US3`）分组，确保每个垂直切片可独立实现与验证。

## 格式说明：`[ID] [P?] [Story] 任务描述`

- **[P]**: 可并行执行（涉及不同文件、无前置依赖冲突）
- **[Story]**: 所属用户故事标签（`US1`、`US2`、`US3`）

---

## 第一阶段：基础契约与会话支撑

**目标**: 在不破坏现有协议 `1.0` 与非隔离会话的前提下，补齐协议类型、会话模型及快照根校验扩展点。

- [x] T001 在 `shared/protocol.ts` 中扩展 Worktree 协议契约：新增 `WorktreeStatus`、`WorktreeMergeStrategy`、`WorktreeInfo`、`WorktreeFileChange`、`WorktreeDiffResult`、`WorktreeMergeParams`、`WorktreeMergeResult`、`WorktreeDiscardParams`、`WorktreeDiscardResult`、`DEFAULT_WORKTREE_ENABLED = false`、`MAX_ACTIVE_WORKTREES = 5`；在 `METHODS` 增加 `WorktreeList` / `WorktreeDiff` / `WorktreeMerge` / `WorktreeDiscard`；在 `InitializeResult.capabilities` 增加 `worktree?: boolean`，在 `SessionCreateParams` / `SessionCreateResult` / `SessionResumeResult` 增加可选 `worktree` 字段。
- [x] T002 [P] 在 `src/daemon/sessionManager.ts` 中为 `Session` 挂载 `worktree?: WorktreeInfo` 元数据与 `setWorktree` / `getWorktree` 方法，使 `Session.resume()` 返回当前关联 `worktree`，并更新 `SessionManager.prune()` 以避免回收仍绑定未清理活跃/冲突工作树的会话记录。
- [x] T003 [P] 在 `src/daemon/sessionSnapshot.ts` 中支持按会话级有效工作区根（`workspaceRootOverride?: string`）校验并还原影子快照，确保隔离工作树内的 `write_file` / `apply_patch` 与 `session.rollback` 互不污染主工作区。

**检查点**: 运行 `npm run typecheck`，确认共享协议类型与核心状态模块编译零报错。

---

## 第二阶段：用户故事 1 — 创建隔离 Worktree 会话并在独立工作树中执行（P1，MVP）

**目标**: 实现核心 `WorktreeManager` 的创建、fail-closed 前置校验、异常补偿回滚、持久化注册表，并把工作树上下文彻底接入 `server.ts` 的 `AgentContext`、命令沙箱、`RepoMapIndex` 与 `file.read`。

**独立验收测试**: 运行 `npm test -- src/daemon/worktreeManager.test.ts src/daemon/server.test.ts`，验证在真实临时 Git 仓库中创建隔离会话并修改/运行命令期间主工作区文件与 `git status` 零改动，主工作区脏缓冲不污染隔离读取，非法仓库与越界边界均按 fail-closed 拒绝。

### 用户故事 1 实现任务

- [x] T004 [US1] 实现 `src/daemon/worktreeManager.ts` 的基础内核与创建流程：封装无 shell 的 `execFile('git', ..., { shell: false })` 辅助函数（含 `--` 分隔、超时与输出上限）、`safeSessionSegment` 与 `codehelm/wt-<shortId>` 命名规范、`.codehelm/worktrees/registry.json` 原子读写与 `ensureCodeHelmDir` / `hardenCodeHelmDirAcl` 权限加固、全量 fail-closed 前置校验（仓库根、有效 `HEAD`、禁止收紧型 `allowedDirs`、禁止多根歧义、`MAX_ACTIVE_WORKTREES = 5` 上限）、`createForSession(sessionId)` 与失败补偿回滚。
- [x] T005 [US1] 在 `src/daemon/server.ts` 中实例化 `WorktreeManager`：扩展 `InitializeResult.capabilities.worktree = true`；在 `METHODS.SessionCreate` 接收 `worktree?: boolean`，校验 `allowedDirs` 兼容后调用 `worktreeManager.createForSession`，创建失败按协议错误返回并回滚会话创建；在 `AgentContext` 中把隔离会话的 `workspaceRoot` / `workspaceRoots`、专属 `CommandSandbox`（`detectSandbox([worktree.path])`）与专属 `RepoMapIndex([worktree.path])` 锁定到工作树路径，隔离模式下 `readFile` / `isDirty` 屏蔽主工作区脏覆盖层并直接从工作树读盘，同时保持 `trajectoryStore` 落盘于主工作区 `.codehelm/trajectory/`，并在创建工作树时记录系统轨迹；扩展 `METHODS.FileRead` 的路径解析以合法放行连接下已注册工作树内的只读查看。
- [x] T006 [P] [US1] 新建 `src/daemon/worktreeManager.test.ts` 并编写第一批真实 Git 仓库单测：覆盖正常创建、工作树目录与分支规范、写入/命令期间主工作区零变化、非 Git 目录/空仓库/工作区为子目录/超 `MAX_ACTIVE_WORKTREES` 拒绝、恶意会话 ID 路径注入拒绝及创建异常零残余补偿回滚。
- [x] T007 [US1] 在 `src/daemon/server.test.ts` 中新增集成单测：验证通过 JSON-RPC `session.create({ worktree: true })` 发起 `session.send` 时所有文件读写、沙箱 `cwd` 与 `repo_map` 限定在工作树内，主工作区 `conn.dirty` 不污染工作树读取，且 `file.read` 支持工作树内文件并拦截工作树外路径。

**检查点**: 用户故事 1（MVP）独立通过单测，隔离执行安全闭环成立。

---

## 第三阶段：用户故事 2 — 审阅隔离改动并安全合并回主工作区（P2）

**目标**: 实现基于 `baseCommit` 的结构化差异生成（含未跟踪文件与截断保护）、主工作区脏缓冲与清洁度预检、`squash` / `merge` 双策略合并及三方冲突原子回退，并暴露 `worktree.diff` 与 `worktree.merge` RPC。

**独立验收测试**: 运行 `npm test -- src/daemon/worktreeManager.test.ts src/daemon/server.test.ts`，验证差异统计准确性、主工作区脏缓冲/未提交改动被 100% 拦截、无冲突合并成功与自动清理、冲突场景主工作区原子回退干净且工作树改动保持完整。

### 用户故事 2 实现任务

- [x] T008 [US2] 在 `src/daemon/worktreeManager.ts` 中实现 `diffSession(sessionId)`：基于创建时记录的 `baseCommit` 收集工作树内已提交、已修改/暂存及未跟踪文件的变更列表（`added` / `modified` / `deleted` / `renamed` / `untracked`）、增删行数统计与 128 KB 有界统一 Diff 输出（越界设 `truncated: true`），不污染工作树自身未提交状态。
- [x] T009 [US2] 在 `src/daemon/worktreeManager.ts` 中实现 `mergeSession(sessionId, opts)`：前置校验证明会话关联工作树可用、接收调用方提供的编辑器脏文件校验结果（主工作区存在脏文档直接拒合并返回 `dirtyFiles`）以及主工作区 `git status --porcelain` 清洁度检查；将工作树内待合并改动收敛为临时提交（若未配 `user.name`/`user.email` 仅用单次 `-c` 注入临时作者信息）；支持 `strategy: 'squash'`（`git merge --squash --no-commit` + 冲突 `git reset --merge`）与 `'merge'`（`git merge --no-ff` + 冲突 `git merge --abort`）；冲突时标为 `'conflict'` 保留工作树并返回 `conflictFiles`，成功时按 `cleanup !== false` 自动销毁工作树与临时分支并更新注册表为 `'merged'`。
- [x] T010 [US2] 在 `src/daemon/server.ts` 中实现 `METHODS.WorktreeDiff` 与 `METHODS.WorktreeMerge`：在执行 `worktree.diff` / `worktree.merge` 前校验目标会话非 `running` / `pending_*`（否则返回 `ERROR_CODES.Busy`）；合并前把 `conn.dirty` 中属于主工作区的文件集合传给 `worktreeManager.mergeSession` 拦截脏覆盖；合并成功/冲突后均记录系统轨迹。
- [x] T011 [P] [US2] 在 `src/daemon/worktreeManager.test.ts` 与 `src/daemon/server.test.ts` 中补充 Diff 与合并测试：覆盖已改/未跟踪文件差异统计、超大 Diff 截断、运行中会话返回 `Busy`、主工作区编辑器脏文档与未提交文件拒绝合并、`squash` 与 `merge` 成功流，以及三方冲突后主工作区 `git status` 归零干净且工作树保留为 `'conflict'` 的断言。

**检查点**: 用户故事 1 与用户故事 2 全部通过，形成从隔离执行到审阅合并的完整生产闭环。

---

## 第四阶段：用户故事 3 — 丢弃隔离、崩溃孤儿恢复与前端交互控制（P3）

**目标**: 实现显式丢弃、重启孤儿工作树扫描对账、`worktree.list` / `worktree.discard` RPC，以及 VS Code 设置项与侧边栏「隔离」开关/状态操作界面。

**独立验收测试**: 运行 `npm test -- src/daemon/worktreeManager.test.ts src/daemon/server.test.ts src/configAccessor.test.ts src/webview/panel.test.js`，验证模拟重启孤儿识别与完整清理、默认开关持久化，以及 Webview 发送开关与调用差异/合并/丢弃指令。

### 用户故事 3 实现任务

- [x] T012 [US3] 在 `src/daemon/worktreeManager.ts` 中实现 `discardSession(sessionId)`（强制删除工作树目录、`git worktree prune`、删除临时分支 `codehelm/wt-*` 并更新注册表为 `'discarded'`）与 `listWorktrees(activeSessionIds)`（读取 `registry.json` 并与 `git worktree list --porcelain` 对账：若工作树目录存在且不在当前 Daemon 活跃会话集合中，标记状态为 `'orphaned'`）。
- [x] T013 [US3] 在 `src/daemon/server.ts` 中实现 `METHODS.WorktreeList`（返回经过孤儿对账的当前全部未归档工作树列表）与 `METHODS.WorktreeDiscard`（拦截 `running` / `pending_*` 会话返回 `Busy`，执行彻底清理并写入系统轨迹）。
- [x] T014 [P] [US3] 在 `package.json`、`src/configAccessor.ts`（及 `src/configAccessor.test.ts`）中新增并校验配置项 `codehelm.agent.worktreeDefault`（布尔值，默认 `false`），支持配置面板读写与越界默认值兜底。
- [x] T015 [US3] 在 `src/webviewPanel.ts` 中接通 Worktree 宿主链路：建连 `initialize` 时记录 Daemon 是否声明 `capabilities.worktree`；支持前端在新建隔离会话时调用 `session.create({ worktree: true })`、响应前端发起的 `worktree.diff` / `worktree.merge` / `worktree.discard` / `worktree.list` 请求，并支持通过 VS Code 轻量只读展示或卡片输出隔离差异报告。
- [x] T016 [US3] 在 `media/webview.html`、`media/webview.css`、`src/webview/panelCore.js`、`src/webview/composer.js`、`src/webview/cards.js` 中增加前端交互组件：在输入区添加「隔离」模式开关（遵循 `worktreeDefault` 初始值且在能力不支持时禁用提示），并在消息流/状态条显示当前工作树分支名、差异查看、合并回主分支与丢弃隔离按钮。
- [x] T017 [P] [US3] 在 `src/daemon/worktreeManager.test.ts` 与 `src/webview/panel.test.js` 中补充测试：验证模拟进程重启后的孤儿识别与彻底零残留丢弃、工作树已不存在时清理容错，以及 Webview 开关与操作按钮的消息派发和状态同步。

**检查点**: 用户故事 1、2、3 全部就绪且独立可测。

---

## 第五阶段：冒烟测试、文档同步与全量质量门禁

**目标**: 补充真实 Daemon Git Worktree 端到端冒烟用例，同步协议与用户文档，验证全套质量门禁与打包体积要求。

- [x] T018 在 `scripts/smoke.js` 中新增真实 Daemon Git Worktree 端到端冒烟流程（初始化临时 Git 仓库 -> `session.create({ worktree: true })` -> 在工作树中通过补丁修改文件并校验主工作区未变 -> `worktree.diff` -> `worktree.merge` -> 验证改动落盘主工作区且临时分支/工作树已清空）。
- [x] T019 [P] 同步更新 `PROTOCOL.md`（记录 `capabilities.worktree`、`session.create({ worktree })` 及 `worktree.list/diff/merge/discard` 契约与错误码）、`README.md` 与 `CHANGELOG.md`（`[Unreleased]` 条目）。
- [x] T020 执行全量验证门禁：`npm run format`、`npm run check`（`check:workflows`、`format:check`、`lint`、`typecheck`、`typecheck:web`、`build`、`test`、`smoke`、`check:package`）与 `npm run smoke:protocol`，确认 VSIX 体积符合门槛且对照 `quickstart.md` 与 `spec.md` 收敛通过。

---

## 依赖关系与执行顺序

- **第一阶段（基础契约）**: `T001` → `T002` / `T003`（可并行）— 阻塞后续所有阶段。
- **第二阶段（US1 P1 MVP）**: `T004` → `T005` → `T007`；`T006` 在 `T004` 定义导出接口后即可并行编写。
- **第三阶段（US2 P2）**: `T008` + `T009` → `T010` → `T011`。
- **第四阶段（US3 P3）**: `T012` → `T013` → `T015` → `T016` → `T017`；`T014`（配置项）可与 `T012` 并行。
- **第五阶段（收口与门禁）**: `T018` + `T019`（并行）→ `T020` 最终门禁验收。

## 实施策略

1. **MVP 先行**: 先完成第一阶段与第二阶段（US1），确保隔离工作树创建、路径/沙箱边界与零污染前提 100% 稳固后再展开合并逻辑。
2. **安全回流核心**: 在第三阶段重点把主工作区脏缓冲检查与三方冲突原子回退做扎实，确保“宁可不合、绝不覆写、冲突即原样还原”。
3. **前端克制轻量与全量回归**: 第四阶段沿用现有无框架轻量组件与 CSS 变量，严控包体积并完成第五阶段真实 Git 仓库冒烟与协议兼容验证。
