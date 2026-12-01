# Implementation Plan: Git Worktree 任务隔离与安全合并

**Branch**: `feat/v1.2-git-worktree` | **Date**: 2026-11-29 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `/specs/002-git-worktree-isolation/spec.md`

## Summary

在 CodeHelm 单核本地 Daemon 内核中实现完整的 Git Worktree 任务隔离闭环，并向上通过 JSON-RPC 1.0 向后兼容协议与 VS Code 侧边栏提供可控开关与审阅合并操作：

1. **`src/daemon/worktreeManager.ts`**：零外部依赖 Git Worktree 生命周期管理器（全程通过 `execFile('git', ..., { shell: false })` 与 `--` 分隔），涵盖 fail-closed 前置校验、隔离工作树创建与补偿回滚、基于 `baseCommit` 的有界差异统计与 Diff 生成、主工作区清洁预检（联合编辑器 `dirty` 状态与 `git status`）、`squash` / `merge` 双策略合并及冲突原子回退、显式丢弃清理，以及基于 `.codehelm/worktrees/registry.json` 的重启孤儿发现与对账。
2. **`src/daemon/server.ts` / `sessionManager.ts` / `sessionSnapshot.ts`**：将工作树实例绑定到 `Session` 生命周期（含空转回收防误删保护与会话级有效根快照还原），隔离会话内所有 `AgentContext`（工具路径、工作树专属 `CommandSandbox` 与 `RepoMapIndex`、屏蔽主工作区脏缓冲、轨迹保留于主工作区 `.codehelm/`），放行受控 `file.read` 查看工作树文件，并新增 `worktree.list` / `worktree.diff` / `worktree.merge` / `worktree.discard` RPC 方法及系统轨迹审计。
3. **VS Code 宿主与前端控制面**：在 `package.json`、`ConfigAccessor`、`DaemonManager` 与轻量 Webview 模块中增加 `codehelm.agent.worktreeDefault` 设置、「隔离」会话开关及工作树差异审阅/合并/丢弃操作条，零新增运行时依赖且不打破既有侧边栏布局。

## Technical Context

**Language/Version**: TypeScript 5.x (strict) + Webview ES2022 JS，Node.js >= 20，esbuild 打包  
**Primary Dependencies**: 零新增运行时依赖（继续仅保留 `ws`）；复用 Node 内置 `child_process.execFile`、`fs`、`path` 与现有 `shared/codehelmDir.ts`、`src/daemon/paths.ts`、`src/daemon/sandbox.ts`、`src/daemon/repoMap.ts`  
**Storage**: `.codehelm/worktrees/<safeSessionId>/` 与 `.codehelm/worktrees/registry.json`（原子写 + `0700`/`0600` + Windows DACL 加固）；审计轨迹沿用主工作区 `.codehelm/trajectory/<sessionId>.jsonl`  
**Testing**: Vitest (`npm test`, `--pool=threads`) 真实临时 Git 仓库单测 + 协议集成测试 + `scripts/smoke.js` + `scripts/smokeProtocol.js` + `scripts/checkPackage.js`  
**Target Platform**: Windows / macOS / Linux（Node Daemon + VS Code 扩展宿主；Linux 兼容 `bwrap` 沙箱）  
**Project Type**: Local Agent Daemon + VS Code Extension Host（单核多端架构）  
**Performance Goals**: Worktree 创建 < 1s，Diff 生成 < 500ms；零阻塞心跳与事件流  
**Constraints**: 零新增 runtime npm 依赖；VSIX 保持在 `scripts/checkPackage.js` 门槛内（`<= 320 KB`）；不破坏 `PROTOCOL.md` v1.0 与 `examples/python-daemon/codehelm_daemon.py`；最多并发 5 个未清理工作树（`MAX_ACTIVE_WORKTREES = 5`）

## Constitution Check

*GATE: Checked pre-design against `.specify/memory/constitution.md` v1.0.0.*

- **Principle I (Single-Core Headless Daemon & Open Protocol First)**: PASS — Worktree 创建、隔离、Diff、合并、孤儿对账与清理核心逻辑全部落在 `src/daemon/worktreeManager.ts` 与 `server.ts`；新增协议字段（`capabilities.worktree?`、`SessionCreateParams.worktree?` 与 `worktree.*` RPC）完全可选且向后兼容 `protocolVersion: '1.0'`，Python 参考 daemon 与旧客户端不受影响。
- **Principle II (Fail-Closed Local Security & Human-in-the-Loop Control)**: PASS — 所有前置校验（仓库根、有效 `HEAD`、`allowedDirs`、多根限制、并发上限、分支/会话 ID 正则）均 fail-closed；全部 `git` 命令使用无 shell `execFile` + `--`；隔离会话沙箱（`ProcessSandbox` / Linux `bwrap`）与 `resolveTarget` 严守工作树边界；合并前强制检查编辑器脏缓冲与主工作区干净状态，冲突立即原子回退，并由用户通过 `worktree.merge` / `worktree.discard` 明确授权。
- **Principle III (Minimal Dependencies & Lean Footprint)**: PASS — 零新增 npm 运行时依赖，全量纯 TypeScript + 标准库实现，预计包体积可控在 `320 KB` 门槛以内。
- **Principle IV (Test-First Verification & Honest Observability)**: PASS — `worktreeManager.test.ts` 使用真实 `git init` 临时仓库覆盖创建、路径隔离、差异、脏文档拦截、无冲突 `squash`/`merge`、三方冲突原子回退、崩溃孤儿恢复与注入拒绝；Worktree 关键生命周期写入结构化 `trajectory('system', ...)`；最后执行全套 `npm run check` 与 `npm run smoke:protocol`。
- **Principle V (Incremental Vertical Slices)**: PASS — 按 基础契约 → US1 隔离执行(MVP) → US2 差异审阅与合并 → US3 孤儿恢复与前端交互 → 冒烟与文档 垂直切片推进。

## Project Structure

### Documentation (this feature)

```text
specs/002-git-worktree-isolation/
├── spec.md               # 功能规格说明书
├── checklists/
│   └── requirements.md   # 规格质量检查单
├── research.md           # 技术研究与关键设计决策
├── data-model.md         # 实体、协议与状态迁移模型
├── plan.md               # 本技术方案
├── quickstart.md         # 端到端验证指南
└── tasks.md              # 中文任务清单
```

### Source Code (repository root)

```text
shared/
└── protocol.ts                     # 新增 Worktree 类型、METHODS.Worktree*、capabilities.worktree?、默认常量

src/
├── configAccessor.ts               # 读取/保存 agent.worktreeDefault
├── configAccessor.test.ts          # 配置存取单测
├── daemonManager.ts                # 向客户端/面板透传 worktree 能力状态（按需）
├── webviewPanel.ts                 # 透传 session.create({ worktree }) 及 worktree.diff/merge/discard 指令与结果卡片
└── daemon/
    ├── worktreeManager.ts          # ★ 新增：Git Worktree 创建、差异、安全合并、冲突回退、丢弃与孤儿对账
    ├── worktreeManager.test.ts     # ★ 新增：真实临时 Git 仓库单测与安全边界测试
    ├── sessionManager.ts           # Session 关联 WorktreeInfo、resume() 带回、活跃工作树回收保护
    ├── sessionSnapshot.ts          # 支持按会话有效工作区根校验快照还原
    ├── server.ts                   # 接入 WorktreeManager：隔离上下文/沙箱/RepoMap/file.read、实现 worktree.* RPC
    └── server.test.ts              # 协议层 Worktree 生命周期与孤儿恢复测试

media/
├── webview.html                    # 输入区「隔离」开关与工作树状态操作条容器
└── webview.css                     # 轻量复用现有 toggle/bar 样式

src/webview/
├── panelCore.js / composer.js / cards.js  # 「隔离」开关状态、工作树信息条与 diff/merge/discard 交互
└── panel.test.js                   # Webview UI 交互单测

package.json                        # 声明 codehelm.agent.worktreeDefault 配置项
scripts/smoke.js                    # 真实 Daemon Worktree 隔离创建→修改→合并→清理端到端冒烟
PROTOCOL.md / README.md / CHANGELOG.md  # 同步协议与功能文档
```

**Structure Decision**: 延续 CodeHelm 现有扁平 `src/daemon/` 分层（与 `sessionSnapshot.ts`、`memoryStore.ts`、`repoMap.ts` 并列），把 Git Worktree 操作收拢到单一模块 `worktreeManager.ts`，避免把子进程命令拼接与 Git 状态机散落在 `server.ts` 中。

## Complexity Tracking

无宪法违例，本节留空。
