/**
 * 持久化轨迹（P3.4 / 企业级加固）。
 *
 * 把 trajectory.record 追加进工作区 .codehelm/trajectory/<sessionId>.jsonl，作为审计日志 /
 * 后续回放的数据源。写入失败静默忽略（轨迹持久化非关键路径）。
 *
 * 加固点：
 *  - 脱敏：写入前对 record 做 redactRecord，剔除 API Key / Token / 密码 / 私钥等敏感词面。
 *  - 异步缓冲：字段以内存 buffer 暂存，flush() 批量落盘，避免在流式热路径里做同步 fsync。
 *  - 权限：轨迹可能含敏感命令输出，所以要限制可读范围。POSIX 上靠目录 0700 / 文件 0600；
 *    Windows 上没有文件模式（`mode` 只切只读位、碰不到 DACL），真正的隔离由 `.codehelm/` 的 DACL
 *    收紧负责（`shared/codehelmDir.ts#hardenCodeHelmDirAcl`，子目录与文件在创建时自动继承）。
 *  - 轮转：命中大小上限归档为 <sessionId>-<ts>.jsonl，重新开始新文件。
 */
import * as fs from 'fs';
import * as path from 'path';
import { EventTrajectory } from '../../shared/protocol';

/**
 * 脱敏规则表（按数组顺序依次应用；命中部分换成 [REDACTED]，能保留可读前缀的就保留）。
 *
 * 两条排序原则：
 *  ① **越具体越靠前**：`sk-ant-…` 排在通用的 `(sk|pk)-` 之前。两者目前不会同时命中，
 *     这只是防御性排序 —— 将来若某家把前缀改得和通用形态重叠，顺序错了就会只脱一半。
 *  ② **整块的东西最先处理**：私钥是跨行的块，块内任何一行被其它规则先改写，都会让
 *     BEGIN/END 对不上，于是整块逃过脱敏。放最前面的代价是零。
 *
 * 只收**形状确定**的凭据（固定前缀或固定长度）。宁可漏掉某个自建服务的随机串，
 * 也不用「长度像密钥就脱」这种模糊规则 —— 那会把正常的哈希、base64 输出、构建 ID 一起打码，
 * 审计日志随之失去可读性。
 */
const REDACTION_RULES: { re: RegExp; repl: string }[] = [
  // ---- 私钥（PEM）：跨行，必须按块处理 ----
  // 完整块。正文是跨行 base64，所以用 [\s\S] 而不是 `.`（这些正则都没有 s 标志）。
  // 正文上限 16 KB + 惰性匹配：遇到「只有 BEGIN 没有 END」时，不会把后面整段输出逐字符回溯一遍。
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{0,16384}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    repl: '[REDACTED PRIVATE KEY]',
  },
  // 半截块 —— 命令输出被截断时最常见（END 行连同后半截一起丢了）。
  // 只吃掉 BEGIN 之后**连续的 base64 行**，不碰后面的普通文本：一条被截断的私钥
  // 不该把同一段审计日志里的其它内容一起吞掉。
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(\r?\n[ A-Za-z0-9+/=]{4,})+/g,
    repl: '[REDACTED PRIVATE KEY]',
  },

  // ---- 云厂商 / 代码托管的固定前缀凭据 ----
  { re: /AIza[0-9A-Za-z_-]{35}/g, repl: '[REDACTED]' }, // Google API Key（含前缀固定 39 字符）
  { re: /github_pat_[A-Za-z0-9_]{22,}/g, repl: '[REDACTED]' }, // GitHub fine-grained PAT
  { re: /gh[pousr]_[A-Za-z0-9]{20,}/g, repl: '[REDACTED]' }, // GitHub 传统 Token
  { re: /glpat-[A-Za-z0-9_-]{20,}/g, repl: '[REDACTED]' }, // GitLab PAT
  { re: /sk-ant-[A-Za-z0-9_-]{20,}/g, repl: '[REDACTED]' }, // Anthropic
  { re: /(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, repl: '[REDACTED]' }, // Stripe（下划线分隔）
  { re: /((?:sk|pk)-)[A-Za-z0-9]{16,}/g, repl: '$1[REDACTED]' }, // OpenAI 风格（留下前缀，便于判断来自哪家）
  { re: /AKIA[0-9A-Z]{16}/g, repl: '[REDACTED]' }, // AWS Access Key ID
  { re: /xox[baprs]-[A-Za-z0-9-]{10,}/g, repl: '[REDACTED]' }, // Slack Token

  // ---- 通用「键=值」形态，兜住没有固定前缀的自建服务 ----
  // 值有三种形态，按顺序试：① 双引号包裹 ② 单引号包裹 ③ 裸值（吃到空白）。
  //   - 引号成对时**连引号一起**换成 [REDACTED]：旧写法只吃到第一个空格，`password="my pass word"`
  //     会落盘成 `password="[REDACTED] pass word"` —— 后半截明文照样泄进审计日志。整段替换
  //     比"保留引号 + 部分打码"更不容易误读。
  //   - 闭合引号写成 `"?` 而不是 `"`：命令输出撞到长度上限时是 `password="abc def` 这种半截形态，
  //     要求闭合就一个字符都匹配不上、整段明文留下；可选闭合能把它整段脱掉。
  //   - `[^"\n]` 里的 `\n` 不能省：引号没闭合时若允许跨行，会把后续整段日志一起打成 [REDACTED]。
  //   - 键名侧加 `['"]?`：JSON 形态 `{"password": "…"}` 的键名自带引号，不加则整条规则不命中。
  { re: /(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, repl: '$1[REDACTED]' }, // Bearer 令牌
  {
    re: /(api[_-]?key['"]?\s*[:=]\s*)("[^"\n]*"?|'[^'\n]*'?|[^\s'"]+)/gi,
    repl: '$1[REDACTED]',
  },
  {
    re: /(token['"]?\s*[:=]\s*)("[^"\n]*"?|'[^'\n]*'?|[^\s'"]+)/gi,
    repl: '$1[REDACTED]',
  },
  {
    re: /((?:password|passwd|secret)['"]?\s*[:=]\s*)("[^"\n]*"?|'[^'\n]*'?|[^\s'"]+)/gi,
    repl: '$1[REDACTED]',
  },
];

export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  for (const { re, repl } of REDACTION_RULES) {
    out = out.replace(re, repl);
  }
  return out;
}

function redactRecord(record: EventTrajectory): EventTrajectory {
  const copy: EventTrajectory = { ...record };
  // P2-8：结构化字段（tool / detail / 未来新增项）都可能引用命令原文、路径或工具输出。
  // 此前只对 `detail` 脱敏 —— 加字段时极易漏掉一处，而漏一处的后果是把密钥写进审计日志。
  // 因此改为对**所有字符串值**统一脱敏：新增字段自动被覆盖，不需要记得来改这里。
  for (const key of Object.keys(copy) as (keyof EventTrajectory)[]) {
    const value = copy[key];
    if (typeof value === 'string') {
      // 经 unknown 中转：EventTrajectory 无索引签名，直接断言到 Record 会被 TS 判为"类型不相干"
      (copy as unknown as Record<string, unknown>)[key] = redactSecrets(value);
    }
  }
  return copy;
}

export class TrajectoryStore {
  private buffer = new Map<string, string[]>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    private readonly baseDir: string,
    private readonly maxBytes = 5 * 1024 * 1024,
    private readonly autoFlushMs = 1000,
  ) {}

  private fileFor(sessionId: string): string {
    return path.join(this.baseDir, `${sessionId}.jsonl`);
  }

  /** 追加记录到内存缓冲并调度批量落盘（非阻塞、静默失败）。 */
  append(sessionId: string, record: EventTrajectory): void {
    try {
      const line = JSON.stringify(redactRecord(record)) + '\n';
      const lines = this.buffer.get(sessionId) ?? [];
      lines.push(line);
      this.buffer.set(sessionId, lines);
      this.scheduleFlush();
    } catch {
      /* 忽略：轨迹为非关键路径 */
    }
  }

  /** 立即同步落盘所有缓冲（进程退出/会话结束前调用）。 */
  flush(): void {
    if (this.buffer.size === 0) return;
    try {
      fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    } catch {
      /* 忽略 */
    }
    for (const [sessionId, lines] of this.buffer) {
      if (lines.length === 0) continue;
      try {
        const file = this.fileFor(sessionId);
        if (fs.existsSync(file) && fs.statSync(file).size >= this.maxBytes) {
          this.rotate(sessionId, file);
        }
        fs.appendFileSync(file, lines.join(''), { encoding: 'utf8', mode: 0o600 });
      } catch {
        /* 忽略 */
      }
    }
    this.buffer.clear();
    this.clearTimer();
  }

  /** 停止自动落盘并最终 flush（幂等，之后 append 不再生效）。 */
  close(): void {
    if (this.disposed) return;
    this.flush();
    this.disposed = true;
  }

  read(sessionId: string): EventTrajectory[] {
    // 先落盘，避免漏掉缓冲中的记录
    this.flush();
    try {
      const file = this.fileFor(sessionId);
      if (!fs.existsSync(file)) return [];
      const content = fs.readFileSync(file, 'utf8');
      const out: EventTrajectory[] = [];
      for (const line of content.split('\n').filter(Boolean)) {
        try {
          out.push(JSON.parse(line) as EventTrajectory);
        } catch {
          /* 忽略坏行 */
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  private scheduleFlush(): void {
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.autoFlushMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private rotate(sessionId: string, file: string): void {
    const ts = Date.now();
    fs.renameSync(file, path.join(this.baseDir, `${sessionId}-${ts}.jsonl`));
  }
}
