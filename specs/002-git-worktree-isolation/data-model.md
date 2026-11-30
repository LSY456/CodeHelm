# Data Model: Git Worktree 任务隔离与安全合并

## 1. 枚举与状态常量 (`shared/protocol.ts`)

| Type / Constant | Values | Description |
| --- | --- | --- |
| `WorktreeStatus` | `'active' \| 'conflict' \| 'merged' \| 'discarded' \| 'orphaned'` | 隔离工作树生命周期状态 |
| `WorktreeMergeStrategy` | `'squash' \| 'merge'` | 合并回主工作区的策略（默认 `'squash'`） |
| `DEFAULT_WORKTREE_ENABLED` | `false` | `codehelm.agent.worktreeDefault` 默认值 |
| `MAX_ACTIVE_WORKTREES` | `5` | 同工作区同时存在的未清理工作树硬上限 |

## 2. WorktreeInfo

表示绑定到一个会话的 Git Worktree 实例元数据。

| Field | Type | Constraints | Description |
| --- | --- | --- | --- |
| `sessionId` | `string` | 满足 `safeSessionSegment` 约束 | 关联的会话 ID |
| `path` | `string` | 位于 `<workspaceRoot>/.codehelm/worktrees/<safeSessionId>` | 工作树目录绝对规范路径 |
| `branch` | `string` | 固定前缀 `codehelm/wt-`，仅含 `[A-Za-z0-9_-]` | 临时分支名 |
| `baseBranch` | `string` | 若处于 detached HEAD 可为 `'HEAD'` | 创建时的主工作区基准分支名 |
| `baseCommit` | `string` | 40 位 hex SHA | 创建时 `HEAD` 提交哈希，作为 diff 基线 |
| `status` | `WorktreeStatus` | 见上表 | 当前工作树状态 |
| `createdAt` | `number` | epoch ms | 创建时间戳 |
| `updatedAt` | `number` | epoch ms | 最近状态变更时间戳 |
| `mergedCommitSha` | `string \| undefined` | 仅 `strategy === 'merge'` 时填充 | 合并提交 SHA |

## 3. WorktreeFileChange 与 WorktreeDiffResult (`worktree.diff`)

| Field (`WorktreeFileChange`) | Type | Description |
| --- | --- | --- |
| `path` | `string` | 相对工作树根的 POSIX 路径 |
| `status` | `'added' \| 'modified' \| 'deleted' \| 'renamed' \| 'untracked'` | 变更类型 |
| `additions` | `number` | 新增行数 |
| `deletions` | `number` | 删除行数 |
| `oldPath` | `string \| undefined` | 重命名前路径 |

| Field (`WorktreeDiffResult`) | Type | Constraints | Description |
| --- | --- | --- | --- |
| `sessionId` | `string` | non-empty | 目标会话 ID |
| `branch` | `string` | `codehelm/wt-*` | 隔离分支名 |
| `baseCommit` | `string` | 40 位 hex SHA | 基准提交 |
| `files` | `WorktreeFileChange[]` | 按路径字典序排列 | 变更文件列表 |
| `diff` | `string` | 总字节 ≤ `128 KB` | 统一 Diff 文本 |
| `truncated` | `boolean` | — | Diff 是否因超出上限被截断 |
| `totalAdditions` | `number` | `>= 0` | 汇总新增行数 |
| `totalDeletions` | `number` | `>= 0` | 汇总删除行数 |

## 4. WorktreeMergeParams / WorktreeMergeResult (`worktree.merge`)

| Field (`Params`) | Type | Default | Description |
| --- | --- | --- | --- |
| `sessionId` | `string` | 当前连接默认会话 | 待合并的隔离会话 ID |
| `strategy` | `WorktreeMergeStrategy` | `'squash'` | `'squash'` 合入主工作区待提交状态；`'merge'` 生成合并提交 |
| `cleanup` | `boolean` | `true` | 无冲突合并后是否立即销毁工作树目录与临时分支 |

| Field (`Result`) | Type | Description |
| --- | --- | --- |
| `ok` | `boolean` | 是否成功无冲突合并 |
| `strategy` | `WorktreeMergeStrategy` | 实际采用策略 |
| `mergedFiles` | `string[]` | 本次合入主工作区的文件路径列表 |
| `conflictFiles` | `string[]` | 若产生冲突并已原子回退，列出冲突文件路径 |
| `dirtyFiles` | `string[]` | 若因主工作区脏文档/未提交改动被拒，列出拦截文件路径 |
| `cleanedUp` | `boolean` | 是否已清理 worktree 目录与临时分支 |
| `commitSha` | `string \| undefined` | `'merge'` 策略成功时的新提交哈希 |
| `message` | `string` | 面向用户与轨迹的清晰中文结果说明 |

## 5. WorktreeDiscardParams / WorktreeDiscardResult (`worktree.discard`)

| Field (`Params`) | Type | Description |
| --- | --- | --- |
| `sessionId` | `string` | 待丢弃的工作树关联会话 ID |

| Field (`Result`) | Type | Description |
| --- | --- | --- |
| `ok` | `boolean` | 清理是否完成 |
| `removedPath` | `string` | 已删除工作树目录路径 |
| `removedBranch` | `string` | 已清理临时分支名 |
| `message` | `string` | 中文结果说明 |

## 6. 持久化注册表 (`WorktreeRegistry`)

落盘路径：`<workspaceRoot>/.codehelm/worktrees/registry.json`（原子写 + 目录 `0700` / 文件 `0600` / Windows ACL 加固）。

| Field | Type | Description |
| --- | --- | --- |
| `version` | `1` | 注册表结构版本号 |
| `entries` | `Record<string, WorktreeInfo>` | 以 `sessionId` 为键的工作树元数据映射 |

## 7. 协议与会话模型扩展 (`shared/protocol.ts` & `src/daemon/sessionManager.ts`)

- `METHODS` 新增：`WorktreeList: 'worktree.list'`、`WorktreeDiff: 'worktree.diff'`、`WorktreeMerge: 'worktree.merge'`、`WorktreeDiscard: 'worktree.discard'`。
- `InitializeResult.capabilities` 新增：`worktree?: boolean`（内置 Node daemon 恒报 `true`）。
- `SessionCreateParams` 新增：`worktree?: boolean`。
- `SessionCreateResult` 新增：`worktree?: WorktreeInfo`。
- `SessionResumeResult` 新增：`worktree?: WorktreeInfo`。

## State Transitions

```text
session.create({ worktree: true })
  -> fail-closed preflight (repo root, HEAD exists, no restrictive allowedDirs, active < 5)
  -> git worktree add -b codehelm/wt-<shortId> .codehelm/worktrees/<safeSessionId> HEAD
  -> registry[sessionId] = active -> [if registry write fails: rollback worktree & branch]

[active]
  -> worktree.diff -> return bounded diff vs baseCommit (worktree untouched)
  -> worktree.merge (session idle + primary clean + no conn.dirty)
       -> commit pending changes inside worktree (ephemeral user.name/email if unset)
       -> primary workspace squash or --no-ff merge
          -> conflict -> atomic git reset --merge / merge --abort -> [conflict] (primary clean!)
          -> success + cleanup=true  -> remove worktree & delete branch -> [merged]
          -> success + cleanup=false -> retain worktree -> [merged]
  -> worktree.discard (session idle) -> git worktree remove --force + branch -D -> [discarded]

[daemon restart / crash recovery]
  -> registry entry exists on disk/git worktree list, session not running in SessionManager
  -> reconcile -> [orphaned] -> user can worktree.diff / worktree.merge / worktree.discard
```
