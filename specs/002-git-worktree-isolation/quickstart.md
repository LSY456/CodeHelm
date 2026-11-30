# Quickstart Validation Guide: Git Worktree 任务隔离与安全合并

## 1. 核心单元测试（真实临时 Git 仓库）

```powershell
Set-Location "d:\DeepseekHarness\dsh_VScodePlugins"
npm test -- src/daemon/worktreeManager.test.ts src/daemon/server.test.ts src/configAccessor.test.ts src/webview/panel.test.js
```

预期验证项：
- `worktreeManager.test.ts`：
  - 基于 `HEAD` 创建独立工作树（`.codehelm/worktrees/<id>/`）与 `codehelm/wt-*` 分支，非 Git 仓库/空仓库/子目录工作区/超并发上限均 fail-closed；
  - `diff()` 精确统计修改、删除及未跟踪文件并在超大 Diff 下按上限截断；
  - `merge()` 在主工作区存在脏缓冲或未提交改动时 100% 拦截；
  - 三方冲突时 `git reset --merge` / `git merge --abort` 原子恢复主工作区且保留 worktree 为 `'conflict'`；
  - `discard()` 与重启孤儿扫描 `'orphaned'` 对账后实现零目录/零分支残留清理；
  - 恶意会话 ID/路径注入尝试均被拒绝。
- `server.test.ts`：
  - 验证 `session.create({ worktree: true })` 启动后隔离会话内读写/命令沙箱/`repo_map` 均锁定在 worktree 目录、主工作区脏缓冲不串味、`file.read` 可读取合法 worktree 内文件且拒绝越界、`worktree.diff/merge/discard` 完整通过 JSON-RPC 生效。
- `panel.test.js` & `configAccessor.test.ts`：
  - 验证 `codehelm.agent.worktreeDefault` 读写及侧边栏「隔离」开关、工作树操作条状态联动。

## 2. 全套静态、运行期、冒烟与打包守卫验证

```powershell
Set-Location "d:\DeepseekHarness\dsh_VScodePlugins"
npm run check
if ($LASTEXITCODE -eq 0) { npm run smoke:protocol }
```

预期结果：
- `check:workflows` / `format:check` / `lint` / `typecheck` / `typecheck:web` 全绿；
- `vitest` 全部通过；
- `npm run smoke`（含真实 Daemon 在临时 Git 仓库中完成 Worktree 隔离修改与合并清理）与 `npm run smoke:protocol` 全绿；
- `npm run check:package` 通过（零禁入文件泄漏，VSIX 控制在 320 KB 门槛内）。
