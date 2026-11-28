/**
 * 扩展侧分级日志（P0.3）：OutputChannel 输出，支持 codehelm.log.level 控制。
 */
import * as vscode from 'vscode';

export type LogLevel = 'info' | 'debug';

/**
 * 把配置里的任意值收敛成合法级别：只认 'debug'，其余一律按 'info'。
 *
 * 为什么必须收敛：`get<LogLevel>()` 只是编译期断言，settings.json 是人手写的，
 * 写成 'verbose' 照样能读出来。那样 level 会变成谁也不认识的值，
 * `debug()` 里的 `=== 'debug'` 恒为假，现象与 info 一样却不留任何线索。
 */
function normalizeLogLevel(raw: unknown): LogLevel {
  return raw === 'debug' ? 'debug' : 'info';
}

class DshLogger {
  private channel: vscode.OutputChannel | undefined;
  private level: LogLevel = 'info';

  init(context: vscode.ExtensionContext): void {
    this.channel = vscode.window.createOutputChannel('CodeHelm');
    this.level = normalizeLogLevel(
      vscode.workspace.getConfiguration('codehelm').get<string>('log.level', 'info'),
    );
    context.subscriptions.push(this.channel);
    this.info('logger 初始化完成（level=' + this.level + '）');
  }

  /**
   * 按当前配置立刻切换级别，无需重新 init（`codehelm.log.level` 变更时由扩展入口调用）。
   *
   * 只在级别确实变了时写一条记录：变更事件可能因配置合并、窗口同步等原因重放，
   * 同值反复刷屏会把真正有用的日志挤下去。
   */
  syncLevelFromConfig(): LogLevel {
    const prev = this.level;
    const next = normalizeLogLevel(
      vscode.workspace.getConfiguration('codehelm').get<string>('log.level', 'info'),
    );
    if (next === prev) return next;

    this.setLevel(next);
    this.info(`日志级别已切换：${prev} → ${next}`);
    return next;
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  info(msg: string): void {
    this.write('INFO', msg);
  }

  debug(msg: string): void {
    if (this.level === 'debug') {
      this.write('DEBUG', msg);
    }
  }

  warn(msg: string): void {
    this.write('WARN', msg);
  }

  error(msg: string, err?: unknown): void {
    const detail = err instanceof Error ? ` — ${err.message}` : '';
    this.write('ERROR', msg + detail);
  }

  show(): void {
    this.channel?.show(true);
  }

  private write(level: string, msg: string): void {
    if (!this.channel) return;
    const ts = new Date().toISOString();
    this.channel.appendLine(`[${ts}] [${level}] ${msg}`);
  }
}

export const logger = new DshLogger();
