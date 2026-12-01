# Feature Specification: 轻量代码库索引与长会话上下文自动压缩

**Feature Branch**: `feat/v1.2-context-index`

**Created**: 2026-11-29

**Status**: Draft

**Input**: User description: "阶段 1 Daemon 内核升级 001：轻量代码库索引与长会话上下文自动压缩，提升大仓库定位与长任务稳定性"

## User Scenarios & Testing *(mandatory)*

### User Story 1 - 轻量代码库索引与按需子目录地图 (Priority: P1)

开发者在包含数十至数千个源码文件的工作区发起问答、定位缺陷或跨文件修改请求。无需手动把所有相关文件都通过 `@file` 贴进输入框，本地 Agent 在首轮推理前就能看到一份紧凑、带核心符号摘要的工作区结构地图（Repo Map），并且在需要深挖某个模块时可调用只读索引工具查看指定子目录的符号概览，从而大幅减少盲目列目录与全文搜索的轮次。

**Why this priority**: 大仓库中 Agent 最常见的低效与跑偏原因是“开局不知道代码长在哪里”，往往消耗 3 到 5 轮工具调用才摸清目录与入口。首轮提供轻量且高信噪比的符号地图能立即提升定位精度、缩短响应时间并降低 Token 消耗，且独立交付即可产生完整价值。

**Independent Test**: 在包含多语言源码与嵌套目录的临时工作区中启动会话，验证系统在预算内生成并注入带符号摘要的仓库地图、二次请求命中增量缓存、且模型能通过只读查询工具按子目录检索符号，同时跳过忽略目录与越界符号链接。

**Acceptance Scenarios**:

1. **Given** 一个包含 TypeScript、JavaScript、Python、Go、Rust 等源码文件及忽略目录（如 `node_modules`、`.git`、`dist`、`out`）的工作区，**When** 真实 Agent 启动新会话，**Then** 系统自动构建不超过字符上限的仓库地图注入初始上下文，内容覆盖核心文件路径与顶层导出符号，且不包含忽略目录与二进制文件。
2. **Given** 工作区文件未发生修改，**When** 同一工作区发起第二次会话，**Then** 索引器复用已有文件元数据缓存（按路径、修改时间与字节大小判定），仅对变更文件重新提取符号，构建耗时显著低于冷启动。
3. **Given** 用户提示词或附件中明确提到特定目录、文件名或标识符，**When** 仓库规模超出默认注入预算，**Then** 地图优先保留与当前任务高相关的文件与符号条目，并在末尾显式说明已省略的文件数量。
4. **Given** Agent 处于调研或执行阶段（含计划模式只读阶段），**When** 模型请求查看某一子目录的结构与符号，**Then** 系统通过只读索引查询能力返回该子目录的符号地图，同样严格遵守工作区路径边界与大小上限。

---

### User Story 2 - 长会话上下文结构化自动压缩 (Priority: P2)

开发者进行多轮调试、重构或排障任务，工具调用返回大量文件内容、搜索命中与终端日志，导致会话历史逼近或触发上下文预算上限。系统不再粗暴丢弃最旧的工具轮次只留一句泛泛的裁剪提示，而是把即将移出窗口的历史轮次压缩为结构化工作摘要，保留已读文件结论、已提交或已拒绝的补丁、已跑命令的成败结果与关键决策，再连同近期完整上下文一起送给模型，使长任务在多轮之后依然记得前面的关键事实。

**Why this priority**: 现有滑动窗口裁剪直接删除最旧轮次，长任务经常出现“刚读过的文件又重读”“忘了某个测试已经失败过”“忘了用户拒绝过某个方案”等上下文退化问题。结构化压缩直接解决长会话稳定性，同时保护既有安全不变量（如已批准计划永不丢失、请求体过大时自动降级不崩）。

**Independent Test**: 在低上下文预算下构造包含多轮 `read_file`、命令执行、补丁提案及 `pinned` 计划消息的长会话，验证触发压缩后总估算 Token 严格回到预算内、旧轮次关键事实（文件路径、补丁状态、命令结果）被保留在结构化摘要中、`pinned` 消息与最近完整工具对未被破坏，且在模型摘要超时或 413 紧急降级时自动无缝回退到本地确定性压缩。

**Acceptance Scenarios**:

1. **Given** 一场会话累计消息估算量达到自动压缩触发水位或超出上下文预算，**When** 准备发起下一轮模型调用，**Then** 系统将最旧的可回收轮次整轮压缩为结构化摘要（含已检查文件、文件改动与补丁结果、命令执行结果与阶段结论），并使压缩后消息总估算量回落到预算以内。
2. **Given** 会话在多个轮次中多次触发压缩，**When** 再次压缩更旧的轮次，**Then** 新摘要与旧摘要合并为单一受上限约束的摘要段落，不会在上下文中无限叠加多份重复摘要。
3. **Given** 会话存在已批准计划或收束指令等锁定（pinned）消息，**When** 触发上下文压缩，**Then** 系统绝不删除或改写锁定消息，也不会拆散任何一组工具调用与对应工具结果的配对关系。
4. **Given** 自动压缩启用语义摘要模式但模型摘要请求超时、失败，或上游返回请求体过大（HTTP 413）需要紧急降级，**When** 压缩流程执行，**Then** 系统自动回退到本地确定性结构化压缩并继续完成当前请求，不导致整场会话异常中断。
5. **Given** 历史工具输出中包含敏感凭据形态（如 API Key、Token、私钥片段），**When** 这些轮次被压缩进摘要，**Then** 压缩摘要必须经过凭据脱敏处理，不得把明文凭据持久化或反复回注给模型。

---

### User Story 3 - 索引与压缩的可观测性与可控开关 (Priority: P3)

开发者希望清楚知道系统何时注入了代码库索引、索引覆盖了多少文件、何时触发了上下文压缩以及压缩保留了哪些信息，并能按项目需要开关代码库索引或调整压缩策略，而不影响演示模式或既有外部协议客户端。

**Why this priority**: 透明可控是 CodeHelm 的核心差异化卖点；隐藏在黑盒里的上下文改写会降低工程信任，提供清晰轨迹记录与可配置开关能确保用户在需要时完全掌控行为。

**Independent Test**: 开启与关闭配置项分别运行会话，验证关闭时系统提示词与旧行为逐字节一致；开启时执行迹线中可查到索引加载指标与压缩事件指标（含模式、压缩轮次、估算节省量），且多根工作区与外部协议客户端保持向后兼容。

**Acceptance Scenarios**:

1. **Given** 用户打开执行迹线面板查看一次长会话记录，**When** 该会话使用了代码库索引并触发了上下文压缩，**Then** 迹线中清晰记录索引文件数、命中缓存或重建状态、注入字符数，以及压缩模式、被压缩轮次数与压缩前后估算 Token 数。
2. **Given** 用户在设置中关闭代码库索引或将压缩模式设为纯确定性/关闭，**When** 发起新会话，**Then** Daemon 严格按新配置生效；关闭索引时不扫描工作区也不追加任何地图段落。

### Edge Cases

- 工作区为空目录、仅含二进制/媒体文件，或全部文件均处于忽略目录时：索引返回空结果，不向提示词追加无意义标题或空段落。
- 超大仓库（数万文件或深层嵌套目录）时：索引扫描受最大文件数、最大遍历条目与时间预算硬上限约束，超限时在预算内返回已采集高优先级结果并标记已截断，绝不卡死或 OOM。
- 工作区内存在指向工作区外部的符号链接或 Windows 保留设备名时：索引器一律按规范路径校验跳过，绝不读取工作区外文件。
- 多根工作区（多个文件夹根）时：索引器按根分组展示相对路径，避免不同根下同名文件（如两个 `package.json`）产生歧义。
- 会话历史中全部剩余消息均为锁定消息（如 `system + user + pinned plan`）或无可压缩旧轮次时：压缩器安全退出而不进入死循环，且不虚报“已压缩”。
- 计划模式从只读调研阶段切换到批准后的执行阶段时：调研阶段产生的上下文压缩摘要随系统提示词一同保留到执行阶段，不静默丢失。

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: System MUST scan workspace source files within canonical workspace root boundaries to build a lightweight repository symbol map covering directory layout and top-level symbols (such as functions, classes, interfaces, types, structs, and key headings) across mainstream languages (TypeScript, JavaScript, Python, Go, Rust, Java, C/C++, C#, Markdown).
- **FR-002**: System MUST exclude common non-source and private directories (`.git`, `node_modules`, `dist`, `out`, `build`, `coverage`, `.codehelm`, `.dsh`, `.specify`, `.agents`, `.diffsonar`, `.cursor`, `.workbuddy`, `__pycache__`, `.venv`, `target`) as well as binary files and symlinks resolving outside allowed workspace roots.
- **FR-003**: System MUST enforce strict resource caps during indexing (maximum scanned files, maximum bytes read per file, maximum wall-clock scan time, and maximum injected character budget) so indexing never blocks session startup or exhausts memory.
- **FR-004**: System MUST maintain an in-memory incremental index cache keyed by normalized file path, modification time, and file size so unchanged files are not re-parsed on subsequent sessions or queries.
- **FR-005**: System MUST rank and select repository map entries by relevance to the current user prompt and attached files when total indexed entries exceed the injection budget, and explicitly indicate omitted file counts when truncated.
- **FR-006**: System MUST expose a read-only workspace index query tool available in both normal execution and Plan mode so the agent can request a focused symbol map for any allowed subdirectory on demand.
- **FR-007**: System MUST replace raw lossy history dropping with structured context compaction that extracts and preserves key working facts from evicted turns (inspected files, patch proposals and outcomes, executed commands and exit status/error excerpts, and concise step decisions).
- **FR-008**: System MUST provide a zero-latency deterministic local compaction engine that requires no external model call and serves both as the standalone deterministic mode and as the guaranteed fallback when semantic compaction fails or during HTTP 413 emergency recovery.
- **FR-009**: System MUST support proactive semantic compaction in `auto` mode when estimated context usage crosses a configurable high watermark (default 80% of context budget) with a bounded timeout and automatic fallback to deterministic compaction on any failure or cancellation.
- **FR-010**: System MUST preserve all structural message invariants during compaction: never drop initial system prompt, initial user prompt, or `pinned` messages; never split an assistant tool-call message from its paired tool result messages; merge repeated compactions idempotently into a single bounded summary block; and carry the compaction summary across Plan-to-Execution system prompt transitions.
- **FR-011**: System MUST redact recognized secrets and credentials from all compacted summary text before injecting it back into conversation messages or trajectory logs.
- **FR-012**: System MUST record structured system trajectory entries for both repository map injection and context compaction events, and support user configuration to enable/disable the repository map and select compaction mode (`auto`, `deterministic`, `off`) while remaining 100% backward compatible with existing protocol clients and mock agent.

### Key Entities

- **RepoFileEntry**: Represents one indexed workspace source file, capturing workspace root label, workspace-relative POSIX path, modification timestamp, byte size, detected language, and extracted top-level symbol signatures.
- **RepoMapSnapshot**: Represents a bounded textual projection of selected `RepoFileEntry` records for a specific prompt/subdir query, including total indexed file count, shown count, omitted count, character length, and cache hit metrics.
- **CompactionSummary**: Represents the structured working memory synthesized from evicted conversation turns, organized into bounded sections for inspected files, file changes/patch outcomes, command execution outcomes, and key notes/decisions, with redaction applied.
- **CompactionOutcome**: Represents the result of a single budget enforcement pass, tracking mode (`deterministic` or `semantic`), number of evicted turns, estimated token counts before and after, and whether fallback occurred.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: On a medium repository (at least 100 source files across nested directories), cold repository map generation completes in under 500 ms and warm incremental reuse completes in under 50 ms on a typical developer workstation.
- **SC-002**: Repository map injection stays strictly within its configured character cap (default 4,000 characters) and zero files outside canonical workspace roots or inside ignored directories appear in output.
- **SC-003**: When context compaction triggers on a synthetic multi-turn session exceeding budget, post-compaction estimated tokens fall strictly at or below the active context budget while retaining 100% of `pinned` messages, 100% of intact tool-call/result pairs, and accurate references to evicted inspected files, patch outcomes, and command results.
- **SC-004**: Repeated compactions across 10+ consecutive eviction cycles keep exactly one bounded summary block (never duplicating headers or growing unbounded) and redact 100% of test secret patterns from compacted text.
- **SC-005**: All existing unit tests, new unit tests, end-to-end smoke checks, Python protocol compatibility smoke checks, and VSIX package size/manifest guards pass with zero regressions and zero new runtime npm dependencies.

## Assumptions

- Lightweight static regex/line-based symbol extraction with zero new runtime dependencies satisfies CodeHelm's lean footprint and covers mainstream languages cleanly; full AST/Tree-sitter native bindings are intentionally deferred to avoid bloating the VSIX or adding native binary compilation risk.
- Repository map cache lives in daemon process memory (rebuilt lazily on daemon restart) rather than persisting a separate database file under `.codehelm/`, keeping disk footprint and invalidation complexity minimal.
- Existing `codehelm.agent.maxContextTokens` remains the single source of truth for per-request context budget; compaction triggers relative to that budget rather than introducing conflicting token limit settings.
- Existing protocol version (`1.0`) remains backward compatible; new configuration fields in `initialize` are strictly optional so older clients and `examples/python-daemon/codehelm_daemon.py` require no breaking changes.
