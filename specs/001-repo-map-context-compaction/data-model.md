# Data Model: 轻量代码库索引与长会话上下文自动压缩

## 1. RepoFileEntry

表示一个已被索引的工作区源码文件条目。

| Field | Type | Constraints | Description |
| --- | --- | --- | --- |
| `rootIndex` | `number` | `>= 0` | 所属工作区根索引（多根工作区区分同名文件） |
| `rootLabel` | `string` | non-empty | 工作区根目录名（多根展示前缀） |
| `relPath` | `string` | POSIX `/` 分隔，无前导 `/` | 相对所属工作区根的路径 |
| `absPath` | `string` | 经 `assertPathInsideAny` 校验后的规范路径 | 绝对规范路径（缓存键） |
| `mtimeMs` | `number` | finite `>= 0` | 文件修改时间戳，用于增量缓存失效判定 |
| `size` | `number` | integer `>= 0` | 文件字节大小，用于增量缓存失效判定 |
| `language` | `string` | `'ts' \| 'js' \| 'py' \| 'go' \| 'rs' \| 'java' \| 'c' \| 'cs' \| 'md'` | 检测到的源码语言 |
| `symbols` | `string[]` | 最多 16 条，每条 ≤ 80 字符 | 提取的顶层符号签名摘要 |

## 2. RepoMapSnapshot

表示面向单次会话或单次 `repo_map` 工具调用生成的受限文本地图投影。

| Field | Type | Constraints | Description |
| --- | --- | --- | --- |
| `section` | `string` | 长度 ≤ `maxChars + 200`（含标题与截断注记） | 格式化后的 Markdown/文本段落 |
| `totalIndexed` | `number` | `>= 0` | 本次索引覆盖的源文件总数 |
| `shownFiles` | `number` | `0 <= shownFiles <= totalIndexed` | 本次实际输出的条目数 |
| `omittedFiles` | `number` | `totalIndexed - shownFiles` | 因预算上限省略的条目数 |
| `cacheHits` | `number` | `>= 0` | 命中增量缓存未重读的文件数 |
| `reparsed` | `number` | `>= 0` | 本次新读取并解析的文件数 |
| `chars` | `number` | `>= 0` | `section` 字符数 |
| `truncated` | `boolean` | — | 是否因文件上限、时间预算或字符预算截断 |
| `durationMs` | `number` | `>= 0` | 构建耗时（毫秒） |

## 3. CompactionSummary

表示从被移出的历史轮次中提炼的结构化工作记忆。

| Field | Type | Constraints | Description |
| --- | --- | --- | --- |
| `inspectedFiles` | `string[]` | 去重，最多 12 条，经 `redactSecrets` | 已读/已检索的关键文件路径与摘要 |
| `fileChanges` | `string[]` | 去重，最多 10 条，经 `redactSecrets` | 已应用/已拒绝/失败的补丁与改动记录 |
| `commands` | `string[]` | 去重，最多 8 条，经 `redactSecrets` | 已执行命令与关键成败/报错特征 |
| `notes` | `string[]` | 去重，最多 8 条，经 `redactSecrets` | 助手阶段性关键判断与未完成事项 |
| `rawText` | `string` | 总长 ≤ `MAX_COMPACTION_SUMMARY_CHARS` (2400)，经 `redactSecrets` | 最终拼入 `messages[0]` 标记区块的正文 |

## 4. CompactionOutcome

表示单次上下文预算控制 / 自动压缩执行的结果。

| Field | Type | Constraints | Description |
| --- | --- | --- | --- |
| `messages` | `ChatMessage[]` | 保持 `[0]=system, [1]=user` 及 `pinned` / `tool` 配对不变量 | 压缩后的消息数组（未触发时返回原引用） |
| `compacted` | `boolean` | — | 本次是否实际发生了压缩/裁剪 |
| `mode` | `'none' \| 'deterministic' \| 'semantic'` | — | 实际生效的压缩方式 |
| `fallback` | `boolean` | — | 语义压缩是否因失败/超时回退为确定性压缩 |
| `evictedUnits` | `number` | `>= 0` | 本次移出并吸收进摘要的轮次单元数 |
| `tokensBefore` | `number` | `>= 0` | 压缩前估算 Token |
| `tokensAfter` | `number` | `>= 0` | 压缩后估算 Token |

## 5. Configuration Extensions (`shared/protocol.ts` -> `ModelConfig`)

| Field | Type | Default | Constraints |
| --- | --- | --- | --- |
| `repoMapEnabled` | `boolean \| undefined` | `true` | 为 `false` 时跳过扫描且不注入地图段落 |
| `compactionMode` | `'auto' \| 'deterministic' \| 'off' \| undefined` | `'auto'` | `'auto'` 高水位语义+确定性兜底；`'deterministic'` 纯本地结构化压缩；`'off'` 保留现有基础裁剪行为 |

## State Transitions

```text
Session Start
  -> [repoMapEnabled !== false] buildRepoMapSection(roots, prompt, attachments)
     -> non-empty -> inject into baseSystem + record trajectory('system')
     -> empty     -> skip injection (zero overhead)

Before Each Model Request (sendModelRequest)
  -> estimateMessageTokens(messages)
  -> [compactionMode === 'auto' && tokens >= 0.8 * contextBudget && evictableUnits >= 3]
     -> try semantic compaction (10s timeout)
        -> success -> redact & merge into messages[0] summary block
        -> fail/timeout -> fallback to deterministic compaction
  -> [tokens > contextBudget]
     -> deterministic compaction (evict oldest non-pinned units until <= contextBudget)
        -> redact & merge into messages[0] summary block
  -> [HTTP 413 received && !pushedSinceRequest && attempt < 2]
     -> contextBudget = floor(contextBudget / 2)
     -> deterministic compaction only -> retry
```
