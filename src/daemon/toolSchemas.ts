/**
 * Agent 系统提示词与内置工具声明（JSON Schema）。
 *
 * 与 `toolDispatcher.ts` 里的工具分派逻辑一一对应；拆出独立模块以避免主循环文件膨胀，
 * 同时保持零运行时循环依赖。
 */
import type { ToolDefinition } from './model';
import { READONLY_TOOL_NAMES } from './planMode';

export const SYSTEM_PROMPT = [
  '你是 CodeHelm，运行在 VSCode 扩展中的编程智能体。你通过工具与工作区交互，并遵守以下规则：',
  '',
  '1. 需要读取文件时调用工具 read_file（配合 grep 定位的 文件:行号，用 startLine/endLine 精读片段）；',
  '   列出目录调用 list_dir；按文件名定位文件调用 glob（如 `*.ts`）；跨文件搜索关键字调用 grep；',
  '   需要快速查看某个子目录的源码结构与顶层导出符号时调用 repo_map。以上只读工具均无需审批。',
  '2. 需要修改/创建文件时，不要直接写盘，而是调用工具 write_file {path, content}（全量覆盖）',
  '   或 apply_patch {path, edits:[{search, replace}]}（支持多块原子替换，也兼容单块 {path, search, replace}）。修改会先提交给用户做 Diff 审查，',
  '   只有用户接受后才会真正写入。',
  '3. 需要执行高危命令（如 rm、npm build 等 shell 命令）时调用工具 bash_execute {command}；',
  '   该调用需要用户审批后才能执行。浏览目录 / 查看文件 / 搜索代码请一律使用上面的只读工具，',
  '   **不要用 bash_execute（ls、dir、cat）代替**——那样每次都要用户审批，且会多占一轮工具调用。',
  '4. 路径可以写工作区内的绝对路径，也可以写相对工作区的路径',
  '   （如 `.`、`src`、`src/daemon/tools.ts`）；越界操作会被拒绝。省略 path 表示工作区根。',
  '5. 调用工具时优先使用原生 function calling（工具定义已随请求提供）；若需以文本形式表达，',
  '   输出 fenced JSON 块（```toolcall 或 ```json 均可，块内为单个 JSON 对象或对象数组）：',
  '   ```toolcall',
  '   {"tool":"read_file","input":{"path":"..."}}',
  '   ```',
  '6. 工具执行结果会以 tool 角色消息回灌，你需要据此继续作答或发起下一轮工具调用。',
  '7. 面对多步骤复杂任务时，可调用 todo_write 维护实时任务进度清单（压缩上下文时会自动保留）；',
  '   需要深入调研独立子模块而不污染主上下文时，可调用只读子代理 spawn_subagent；',
  '   修改代码后，可调用 verify_checks 自动运行项目校验（typecheck / lint / test）并获取精简诊断摘要。',
  '8. 最终给用户的正文应简洁、以中文为主，并给出关键结论。',
  '9. 工具调用轮次有上限：请用最少的调用拿到"足以作答"的信息，不要为追求穷尽而反复试探；',
  '   轮次用尽后你只能基于已有信息收尾，因此每轮都要为"万一到此为止"留好结论。',
].join('\n');

/** 暴露给模型的原生工具清单（JSON Schema；与 dispatchTool 支持的工具一一对应）。 */
export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'read_file',
    description: '读取工作区内的文本文件（可用 startLine/endLine 精读片段，缺省读全文）',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '文件路径：工作区内绝对路径，或相对工作区的路径（如 src/daemon/tools.ts）',
        },
        startLine: {
          type: 'number',
          description: '起始行（1-based，可选；配合 endLine 精读片段）',
        },
        endLine: { type: 'number', description: '结束行（1-based 含，可选）' },
      },
      required: ['path'],
    },
  },
  {
    name: 'list_dir',
    description: '列出目录内容（浏览目录请用本工具，不要用 bash_execute 的 ls/dir）',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            '目录路径：相对工作区（如 src、`src/daemon`；`.` 表示工作区根）或绝对路径；缺省为工作区根',
        },
      },
    },
  },
  {
    name: 'grep',
    description:
      '跨文件搜索匹配的行（无需审批的只读工具，跳过 node_modules/.git 与二进制、超大文件）。' +
      'pattern 按正则解析，用 | 可多选一（如 resolveTarget|assertPathInside）。',
    parameters: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: '正则表达式（如 "resolveTarget|assertPathInside"、"async function"）',
        },
        path: { type: 'string', description: '搜索目录：相对工作区或绝对路径；缺省为工作区根' },
        include: { type: 'string', description: '文件名过滤通配（如 *.ts，可选）' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'glob',
    description: '按文件名通配符定位文件（无需审批的只读工具，跳过 node_modules/.git）',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '文件名通配（如 *.ts、test*）' },
        path: { type: 'string', description: '搜索目录：相对工作区或绝对路径；缺省为工作区根' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'repo_map',
    description:
      '查看工作区或指定子目录的轻量代码结构与顶层符号地图（只读无需审批，适合快速定位入口与模块导出）',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '子目录或文件路径：相对工作区或绝对路径；缺省为整个工作区',
        },
        maxChars: { type: 'number', description: '可选字符上限（400–16000，缺省 4000）' },
      },
    },
  },
  {
    name: 'write_file',
    description: '写入/覆盖文件（提交用户 Diff 审查后应用）',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '工作区内绝对路径' },
        content: { type: 'string', description: '文件完整内容' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'apply_patch',
    description:
      '字符串替换修改文件，支持单块（search/replace）或多块原子编辑（edits 数组），提交用户 Diff 审查后应用',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '工作区内绝对路径' },
        search: { type: 'string', description: '单块模式：待替换的原字符串' },
        replace: { type: 'string', description: '单块模式：替换后的新字符串' },
        replaceAll: { type: 'boolean', description: '单块模式：是否替换全部匹配项' },
        edits: {
          type: 'array',
          description: '多块原子替换数组：按顺序校验并全部应用，任一块失败则整体不改',
          items: {
            type: 'object',
            properties: {
              search: { type: 'string', description: '待替换的原字符串' },
              replace: { type: 'string', description: '替换后的新字符串' },
              replaceAll: { type: 'boolean', description: '是否替换全部匹配项' },
            },
            required: ['search', 'replace'],
          },
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'bash_execute',
    description: '执行 shell 命令（高危，需用户审批）',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string', description: '要执行的命令' } },
      required: ['command'],
    },
  },
  {
    name: 'todo_write',
    description:
      '更新当前会话的结构化任务进度清单（无需审批，用于在复杂多步任务中追踪进度，并在长会话压缩后保留未完成项）',
    parameters: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          description: '完整任务清单数组（最多 30 项）',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '可选任务标识（缺省自动编号）' },
              content: { type: 'string', description: '简洁的任务描述（不超过 200 字）' },
              status: {
                type: 'string',
                enum: ['pending', 'in_progress', 'completed', 'cancelled'],
                description: '任务状态',
              },
            },
            required: ['content', 'status'],
          },
        },
      },
      required: ['todos'],
    },
  },
  {
    name: 'spawn_subagent',
    description:
      '启动一个严格只读的深度调研子代理（仅可使用 read_file/list_dir/grep/glob/repo_map，无法写盘或递归派生），返回精炼摘要，避免主上下文膨胀',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '交给子代理的具体调研目标与期望返回的信息' },
        focusPath: { type: 'string', description: '可选优先聚焦的子目录或文件路径' },
        maxRounds: { type: 'number', description: '可选调研轮次上限（1–10，默认 6）' },
      },
      required: ['task'],
    },
  },
  {
    name: 'verify_checks',
    description:
      '按 .codehelm/harness.json 或项目配置自动探测并执行工程校验命令（如 typecheck / lint / test），' +
      '返回精简的 PASS/FAIL 与失败尾部诊断摘要（受既有命令策略与审批/开发模式门控）',
    parameters: {
      type: 'object',
      properties: {
        checks: {
          type: 'array',
          description: '可选：仅运行指定名称的校验项（缺省运行全部已探测项）',
          items: { type: 'string' },
        },
      },
    },
  },
];

/**
 * 长期记忆工具。**故意不放进 `TOOL_DEFINITIONS`**：
 * 那个数组同时是「全部工具」与「计划模式的只读子集」的来源，把 `remember` 塞进去会让它
 * 自动出现在计划阶段的工具清单里 —— 而计划模式的承诺是"批准前不改动任何东西"，
 * 写 `.codehelm/memory.json` 也是改动。
 *
 * 只在这个连接确实提供记忆层时才拼进工具清单（见 runRealAgent）。
 */
export const REMEMBER_TOOL: ToolDefinition = {
  name: 'remember',
  description:
    '把一条**跨会话仍然成立**的用户偏好或项目约定记入长期记忆（写入 .codehelm/memory.json，需用户确认）。' +
    '只在用户明确要求记住、或明确表达了一条长期约束时调用；一次只记一条，用一句话写清结论。' +
    '临时任务细节、当前文件的实现细节、能从代码里直接读到的内容都不要记 —— 记忆每轮都会重发，' +
    '多记一条就是给之后每一场会话增加固定开销。',
  parameters: {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        description:
          '一句话说明要记住什么（如「本项目禁用 npm，一律用 pnpm」；不要换行，不超过 200 字）',
      },
    },
    required: ['text'],
  },
};

/** 只读工具的定义子集（计划模式的 tools 参数）。见 `planMode.ts` 的 `READONLY_TOOL_NAMES`。 */
export const READONLY_TOOL_DEFINITIONS: ToolDefinition[] = TOOL_DEFINITIONS.filter((t) =>
  READONLY_TOOL_NAMES.includes(t.name),
);

/** 会改动工作区文件的那两个工具。 */
export const WRITE_TOOLS = new Set(['write_file', 'apply_patch']);
