# Research & Design Decisions: 轻量代码库索引与长会话上下文自动压缩

## Decision 1: 符号提取方案（零依赖正则/行解析 vs Tree-sitter WASM）

- **Decision**: 采用零依赖、按语言分派的轻量行级解析器提取顶层导出/声明符号（支持 TS/JS、Python、Go、Rust、Java、C/C++、C#、Markdown）。
- **Rationale**:
  - 严格遵守 Constitution Principle III（运行时零新增依赖、VSIX 体积 ≤ 300 KB）。
  - Tree-sitter WASM + 各语言 grammar 文件体积在数 MB 级别，且跨平台打包复杂度高。
  - Repo Map 的目标是给模型提供“文件位于何处 + 对外暴露了哪些类/函数/接口/类型”的高信噪比地图，而非精确类型推导；行级正则对顶层 `export function/class/interface/type/const`、`def/class`、`func/type`、`pub fn/struct/enum/trait`、`## Heading` 覆盖率极高，且冷扫 100+ 文件耗时在百毫秒级。
- **Alternatives considered**:
  - `tree-sitter` / `web-tree-sitter`：准确度更高，但体积超标数倍且违反最小依赖原则，延后至未来独立桌面端按需插件再评估。
  - 仅列目录树不抽符号：对大目录（如 `src/daemon/` 30+ 文件）信息密度不足，模型仍需多次 `read_file` 猜入口。

## Decision 2: 增量缓存策略与失效机制

- **Decision**: 在 Daemon 进程内存维护按规范路径键控的 `Map<string, CachedFileSymbols>`，缓存条目标记 `mtimeMs` 与 `size`；每次生成 Repo Map 时做一次受限目录遍历并对比 `stat.mtimeMs` / `stat.size`，仅重解析新增或变更文件，自动剔除已删除文件。
- **Rationale**:
  - 无需在 `.codehelm/` 落盘额外索引库或维护文件监听器的跨平台句柄泄漏风险。
  - `stat` 几百个文件的开销在 10-30 ms，远小于 50 ms 热复用目标，且结果始终与磁盘严格一致（零脏缓存问题）。
- **Alternatives considered**:
  - `fs.watch` 实时监听：Windows/Linux 上对大目录易触发 `EMFILE` 或漏事件，运维复杂度高。
  - SQLite / JSON 落盘缓存：增加磁盘 I/O 与安全脱敏/清理面，收益对百毫秒级冷构建不明显。

## Decision 3: 相关性排序与预算裁剪

- **Decision**: 从当前用户 `prompt` 与 `attachments`（文件路径、文件名）提取小写词元（支持路径段、驼峰/下划线拆分及中文词段），对候选文件计算轻量相关性分值（路径命中 > 文件名命中 > 符号命中 > 入口文件加权），按分数降序与目录结构稳定输出，严格停在 `maxChars`（默认 4,000 字符）以内，并在末尾标注省略文件数。
- **Rationale**:
  - 大仓库全量注入会挤占上下文预算；相关性优先让 4,000 字符几乎全部命中当前任务模块。
  - 零 LLM 调用、结果完全确定、极易单测。

## Decision 4: 双层上下文压缩架构（确定性保底 + 高水位语义增强）

- **Decision**:
  1. **确定性本地压缩器（`compactMessagesDeterministic`）**：纯本地函数，从被移出的最旧可裁轮次（`assistant + tool*`）中结构化提取四类事实：已检查文件、补丁提案与状态、命令执行与退出结果/报错摘要、助手关键阶段性结论。单次耗时 < 5 ms，零 Token 成本。
  2. **主动语义压缩器（`compactMessagesWithBudget` in `auto` mode）**：当估算 Token 达到 `Math.floor(contextBudget * 0.8)`（高水位）且存在足够旧轮次（≥ 2 个可裁单元）时，在保留最近若干完整轮次（默认保留最近 2 个可裁单元以维持当下连贯性）的前提下，尝试发起一次带 10s 超时、无工具、低 `maxTokens`（800）的模型摘要请求来压缩被移出轮次；任何超时、报错、空响应或取消均静默回退到确定性压缩器，并在轨迹记明 `fallback: true`。
  3. **HTTP 413 紧急降级**：直接走确定性压缩器（绝不再发额外模型请求以免叠加失败），先收缩预算再重试主请求。
- **Rationale**:
  - 兼顾质量与可靠性：`auto` 模式下长任务获得高质量语义压缩，网络抖动、模型不支持、或 413 紧急降级时 100% 由确定性压缩兜底，绝不把会话弄崩。
  - 摘要注入位置：与现有 `CONTEXT_TRIM_NOTICE_PREFIX` 同一机制，幂等地挂在 `messages[0]` 系统消息末尾（用固定标记 `【上下文工作摘要】` 包裹并在再次压缩时替换旧块），完全兼容 OpenAI 与 Anthropic 两条消息转换通路，且不破坏 `[0]=system, [1]=user, [2]=assistant` 不变量。
  - 脱敏：所有进入摘要块的文本强制经过 `redactSecrets()`，防止工具结果中的凭据在压缩后留在系统提示词或轨迹中。
- **Alternatives considered**:
  - 插入一条独立的 `assistant` 或 `user` 摘要消息：容易打破 `applyTokenBudget` 既有索引不变量与 Anthropic 交替角色约束，且多次压缩易堆叠。
  - 仅做模型摘要不做确定性引擎：在 413 降级、离线 mock、或超时场景下会退回裸丢弃，无法满足稳定性承诺。
