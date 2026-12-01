# Research & Design Decisions: Git Worktree 任务隔离与安全合并

## 1. 工作树存储选址与自守隔离

- **决策**: 将全部隔离工作树统一存放在 `<workspaceRoot>/.codehelm/worktrees/<safeSessionId>/`，持久化索引放在 `<workspaceRoot>/.codehelm/worktrees/registry.json`。
- **原因**:
  1. `.codehelm/` 目录首次创建时即写入 `.gitignore`（`*`），天然避免主仓库 `git status` 出现海量未跟踪文件，不污染用户工程提交。
  2. `src/daemon/repoMap.ts` 的 `REPO_MAP_IGNORED_DIRS` 与 `src/daemon/tools.ts` 的默认忽略列表均已包含 `.codehelm`，主工作区索引与全文搜索不会扫进隔离工作树。
  3. 复用 `shared/codehelmDir.ts` 的 `ensureCodeHelmDir` 与 `hardenCodeHelmDirAcl`，在 POSIX 下以 `0700`、Windows 下收紧 NTFS DACL 保护工作树与注册表文件免遭同机其他账户读取。
- **被否决方案**:
  - 在 `os.tmpdir()` 中建工作树：跨卷/跨挂载点在 Linux `bwrap` 沙箱下可能触发额外 bind 复杂度，且 Windows 清理失效后用户不易在仓库旁感知残留磁盘占用。
  - 在仓库父目录建兄弟文件夹 `../repo-wt-xxx`：越过用户打开的工程目录边界，容易在无权限父目录下失败，也可能被安全工具视为越界写入。

## 2. 零依赖 Git 调用与防注入设计

- **决策**: 使用 Node.js 标准库 `child_process.execFile('git', args, { shell: false, cwd, windowsHide: true, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 })`，零新增外部 npm 依赖（如 `simple-git`）。
- **原因**:
  1. 严格遵循 Constitution Principle III（Runtime 仅保留 `ws`，VSIX 控制在 320 KB 内）。
  2. `shell: false` + 参数数组从根本上杜绝命令拼接注入；分支名不由用户输入任意字符串，而是内部按安全会话 ID 生成固定前缀 `codehelm/wt-<shortId>`；涉及路径或修订参数一律使用显式 `--` 分隔符。
  3. 对单文件输出和整体 Diff 设置明确大小上限（`MAX_WORKTREE_DIFF_BYTES = 128 * 1024`），防止二进制或大文件把 JSON-RPC 帧和 Webview 撑爆。

## 3. 前置条件 Fail-Closed 校验清单

在执行 `session.create({ worktree: true })` 前，按以下顺序逐项检查，任一不通过即报错并零副作用退出：

1. **会话合法性**: 会话 ID 经 `safeSessionSegment` 正则校验（仅 `[A-Za-z0-9_-]+`，禁止 `..` 与斜杠），防止路径穿越。
2. **权限边界兼容**: 若连接声明了非空 `capabilities.allowedDirs`，必须包含主工作区根，否则说明客户端意图把可读范围收窄至子目录，此时拒绝派发整仓 `HEAD` 快照到工作树（避免越权访问其它目录）。
3. **多根限制**: Spec 002 首批支持单一 Git 仓库根；若存在多个工作区根（`workspaceRoots.length > 1`）或 `git rev-parse --show-toplevel` 规范路径不等于 `workspaceRoot` 规范路径，直接提示原因并拒绝，不猜测目标仓库。
4. **有效 Git 提交前提**: `git rev-parse --verify HEAD` 必须存在合法提交；空仓库（刚 `git init` 未曾 commit）无法派发 worktree，给出明确错误提示。
5. **并发上限**: 解析 `registry.json` 与 `git worktree list --porcelain` 中的未清理活跃/冲突/孤儿工作树总数，超过 `MAX_ACTIVE_WORKTREES = 5` 拒绝新建并提示用户先合并或丢弃闲置工作树。

## 4. 隔离作用域与「共享而不混用」矩阵

| 能力维度 | 隔离会话内归属 | 理由 |
| --- | --- | --- |
| 工具 `read_file` / `write_file` / `apply_patch` / `list_dir` / `grep` / `glob` | 隔离工作树根目录 | 所有读写编辑限定在工作树，不触碰主工作区 |
| `RepoMapIndex` | 会话独立实例 `new RepoMapIndex([worktree.path])` | 工作树改名/新增文件不能污染主工作区缓存 |
| `bash_execute` `cwd` 与 `CommandSandbox` | 工作树专属 `detectSandbox([worktree.path])` | Windows/macOS 限制在 worktree；Linux `bwrap` 下 `--ro-bind / /` 保持 `.git/worktrees` 元数据可读，仅 `--bind <worktree.path>` 可写，阻断越界写主仓库 |
| 编辑器脏文档覆盖层（`conn.dirty`） | **隔离会话中跳过主工作区脏缓冲** | 主工作区未保存缓冲区与独立 Git 分支 `HEAD` 状态不一致，混用会造出错误旧基线补丁 |
| 审计轨迹（`.codehelm/trajectory/<sessionId>.jsonl`） | **保留在主工作区 `.codehelm/`** | 工作树被丢弃或合并删除后，会话审计记录与成本账单必须继续可查 |
| 影子快照与 `session.rollback` | 按会话生效根（工作树路径）校准边界 | 允许用户在隔离工作树内部仍对单轮 AI 改动做快照级回滚 |
| 连接级 `file.read` | 同时放行主工作区与所属连接合法注册的工作树路径 | Webview/客户端查看 `worktree.diff` 或打开 worktree 文件时可安全只读预览 |

## 5. 差异统计、工作树自动收敛与合并冲突回退

- **差异覆盖范围 (`worktree.diff`)**:
  - 对隔离工作树内尚未提交的修改及未跟踪文件，不能仅用 `git diff baseCommit..branch`（否则 AI 刚通过补丁落盘、尚未 `git add/commit` 的改动全看不见）。
  - 实现策略：在工作树目录内用无副作用临时索引环境变量（`GIT_INDEX_FILE` 指向工作树下临时索引或安全收集未跟踪文件清单 + `git diff baseCommit`），**尽量避免在只读 `worktree.diff` 阶段修改工作树本身状态**；仅在执行 `worktree.merge` 前才在工作树分支上通过 `git add -A` + `git commit` 生成明确快照提交（如当前分支相对 `HEAD` 有新改动）。
  - 若宿主机尚未配置 `user.name` / `user.email`，仅在单次 `git commit` 调用附加 `-c user.name=CodeHelm -c user.email=codehelm@local`，不写 `.git/config`。
- **合并预检与策略 (`worktree.merge`)**:
  1. 会话状态必须为 `idle`，禁止合并 `running` / `pending_*` 会话（返回 `ERROR_CODES.Busy`）。
  2. 核对客户端 `conn.dirty`：若主工作区存在未保存编辑器缓冲，立即拒绝并返回 `dirtyFiles` 列表。
  3. 检查主工作区 `git status --porcelain`：若主工作区存在未提交改动或与改动文件重叠的未跟踪文件，拒绝合并并列出受影响路径。
  4. **策略分支**：
     - `'squash'`（默认）：在主工作区执行 `git merge --squash --no-commit <wtBranch>`；成功后把隔离改动整齐呈现于主工作区暂存/工作区，由用户按常规工作流 Review 后自行 `git commit`。冲突时立即执行 `git reset --merge` 原子清理。
     - `'merge'`：在主工作区执行 `git merge --no-ff -m "Merge CodeHelm worktree <branch>" <wtBranch>` 生成可追溯合并提交（必要时附带一次性 `-c user.name/email` 兜底）；冲突时立即执行 `git merge --abort` 原子回退。
  5. 若工作树合并成功且 `cleanup !== false`，执行 `git worktree remove --force <wtPath>` + `git branch -D <wtBranch>`，更新注册表为 `'merged'`。
- **崩溃孤儿恢复**:
  - 每次创建、合并、丢弃和 `worktree.list` 时原子更新 `.codehelm/worktrees/registry.json`（临时文件写入 + `renameSync`）。
  - 新 Daemon 启动后内存 `SessionManager` 为空，`WorktreeManager.list()` 读取磁盘注册表并结合 `git worktree list --porcelain` 校准：若磁盘目录与 Git worktree 记录仍存在但内存中对应会话不存在，将其状态标记为 `'orphaned'` 并完整保留 `worktree.diff` / `worktree.merge` / `worktree.discard` 能力。
