# Implementation Plan: 轻量代码库索引与长会话上下文自动压缩

**Branch**: `feat/v1.2-context-index` | **Date**: 2026-11-29 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `/specs/001-repo-map-context-compaction/spec.md`

## Summary

在本地 Daemon 内核中新增两大零外部依赖模块：
1. `src/daemon/repoMap.ts`：基于规范路径校验与增量文件元数据缓存的轻量仓库符号地图，支持多语言顶层符号提取、提示词相关性排序、硬预算截断，并在 `realAgent` 首轮系统上下文注入及作为只读工具 `repo_map`（含计划模式）按需查询。
2. `src/daemon/contextCompaction.ts`：升级 `realAgent` 现有纯丢弃式滑动窗口裁剪为结构化工作记忆压缩，内置零延迟确定性压缩引擎作为保底与 413 降级通路，并在 `auto` 模式下于高水位（默认 80%）支持带超时的模型语义摘要压缩，全程复用 `redactSecrets` 脱敏、保住 `pinned` 消息与工具调用配对不变量，并跨计划→执行阶段传递。

同时通过向后兼容的可选配置（`codehelm.agent.repoMapEnabled`、`codehelm.agent.compactionMode`）与执行迹线系统事件，保证完全可观测与可开关。

## Technical Context

**Language/Version**: TypeScript 5.x (strict) targeting Node.js >= 20, bundled via esbuild  
**Primary Dependencies**: 零新增运行时依赖（继续仅依赖 `ws`）；复用现有 `fs` / `path` / `paths.ts` / `tools.ts` / `trajectoryStore.ts`  
**Storage**: 进程内内存增量缓存（`RepoMapIndex` 按 `path + mtimeMs + size` 键控）；轨迹复用现有 `.codehelm/trajectory/<sessionId>.jsonl`  
**Testing**: Vitest (`npm test`, `--pool=threads`) + `scripts/smoke.js` + `scripts/smokeProtocol.js` + `scripts/checkPackage.js`  
**Target Platform**: Windows / macOS / Linux（VS Code 扩展宿主 + 独立 Node Daemon）  
**Project Type**: Local Agent Daemon + VS Code Extension Host（单核多端架构）  
**Performance Goals**: 100+ 源文件仓库冷构建 < 500 ms，缓存命中热复用 < 50 ms；确定性压缩 < 10 ms  
**Constraints**: 零新增运行时 npm 依赖；VSIX 保持在 `scripts/checkPackage.js` 门槛内（`MAX_BYTES = 300 KB`）；不破坏既有 `PROTOCOL.md` v1.0 契约与 `examples/python-daemon/codehelm_daemon.py`  
**Scale/Scope**: 单工作区或多根工作区扫描硬上限（最多索引 600 个源文件、单文件最多读前 24 KB、单次扫描时间预算 350 ms、默认首轮注入预算 4,000 字符；压缩摘要硬上限 2,400 字符）

## Constitution Check

*GATE: Checked pre-research and post-design against `.specify/memory/constitution.md` v1.0.0.*

- **Principle I (Single-Core Headless Daemon & Open Protocol First)**: PASS — 索引与压缩逻辑全部落在 `src/daemon/`，VS Code 侧仅传递可选配置字段；新增 `ModelConfig.repoMapEnabled?` 与 `ModelConfig.compactionMode?` 全为可选字段，旧客户端与 Python 参考 daemon 无需改动。
- **Principle II (Fail-Closed Local Security & Human-in-the-Loop Control)**: PASS — `repoMap.ts` 复用 `assertPathInsideAny` + `readTextCapped` + 目录忽略集，跳过越界符号链接与二进制文件；`repo_map` 为纯只读工具；压缩摘要一律经 `redactSecrets` 脱敏后再注入或入轨迹。
- **Principle III (Minimal Dependencies & Lean Footprint)**: PASS — 零新增运行时依赖，纯 TypeScript 实现，经 esbuild minify 后预计净增 VSIX 约 3-5 KB，远在门槛内。
- **Principle IV (Test-First Verification & Honest Observability)**: PASS — 新增 `repoMap.test.ts` 与 `contextCompaction.test.ts`，扩展 `realAgent.test.ts` / `configAccessor.test.ts` / `scripts/smoke.js`，所有索引加载与压缩事件写入结构化轨迹记录；错误显式降级并记日志/轨迹。
- **Principle V (Incremental Vertical Slices)**: PASS — 按 P1（Repo Map）→ P2（Context Compaction）→ P3（Config & Observability）分片推进，每片独立可测可验。

## Project Structure

### Documentation (this feature)

```text
specs/001-repo-map-context-compaction/
├── plan.md              # 本技术方案
├── research.md          # Phase 0 调研与关键设计决策
├── data-model.md        # Phase 1 实体结构、约束与状态转换
├── quickstart.md        # Phase 1 端到端验证场景
├── checklists/
│   └── requirements.md  # 规格质量检查单
└── tasks.md             # Phase 2 任务清单（由 /speckit-tasks 生成）
```

### Source Code (repository root)

```text
shared/
└── protocol.ts                  # 扩展 ModelConfig: repoMapEnabled?, compactionMode?

src/
├── configAccessor.ts            # 读取/校验/保存 agent.repoMapEnabled 与 agent.compactionMode
├── configAccessor.test.ts       # 新增配置读取与校验单测
├── daemonManager.ts             # 将新增配置透传给 initialize.model
└── daemon/
    ├── repoMap.ts               # ★ 新增：轻量仓库索引、多语言符号提取、增量缓存、相关性排序与格式化
    ├── repoMap.test.ts          # ★ 新增：多语言提取、忽略/越界守卫、缓存命中、相关性排序与预算截断测试
    ├── contextCompaction.ts     # ★ 新增：确定性摘要引擎、语义压缩调用与回退、摘要合并与脱敏、预算执行器
    ├── contextCompaction.test.ts# ★ 新增：不变量、配对完整性、幂等合并、脱敏、超时回退与 413 降级测试
    ├── agent.ts                 # AgentContext 新增 getRepoMapSection? / queryRepoMap?
    ├── planMode.ts              # READONLY_TOOL_NAMES 新增 'repo_map'
    ├── tools.ts                 # 内置工具清单新增只读工具 repo_map 及其分发适配
    ├── realAgent.ts             # 首轮注入 repoMap、sendModelRequest 接入结构化压缩与高水位触发、carryCompaction
    ├── realAgent.test.ts        # 端到端单测：repoMap 注入、repo_map 工具、长会话自动压缩与 413 回退
    └── server.ts                # 实例/连接级挂载 RepoMapIndex、接收并透传 repoMapEnabled / compactionMode

package.json                     # 声明 codehelm.agent.repoMapEnabled 与 codehelm.agent.compactionMode
scripts/smoke.js                 # 补充真实 daemon 冒烟验证：repoMap 轨迹与长会话压缩不破坏主流程
PROTOCOL.md / README.md / CHANGELOG.md  # 同步文档更新
```

**Structure Decision**: 沿用 CodeHelm 现有扁平 `src/daemon/` 模块组织（与 `projectRules.ts`、`memoryStore.ts`、`sessionSnapshot.ts` 同级），把索引与压缩拆成两个零耦合纯逻辑模块，使 `realAgent.ts` 只做编排，最大化可单测性。

## Complexity Tracking

无宪法违例，本节留空。
