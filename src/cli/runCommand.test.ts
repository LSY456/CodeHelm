import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  contentToText,
  FakeChatModel,
  type ChatMessage,
  type ChatModel,
  type FakeTurn,
} from '../daemon/model';
import { TITLE_SYSTEM_PROMPT } from '../daemon/realAgent';
import type { CommandRunner } from '../daemon/tools';
import type { CliIO } from './runtimeConfig';
import { executeRunCommand, parseRunArgs, RUN_HELP_TEXT, type RunJsonPayload } from './runCommand';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'codehelm-cli-run-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows 临时句柄释放偶发延迟，忽略清理异常
      }
    }
  }
});

interface CapturedCliIO {
  io: CliIO;
  getStdout(): string;
  getStderr(): string;
}

function createCapturedIO(
  cwd: string,
  env: NodeJS.ProcessEnv = { CODEHELM_API_KEY: 'sk-test-cli-dummy-key-1234567890' },
  userConfigPath?: string,
): CapturedCliIO {
  let out = '';
  let err = '';
  const isolatedConfigPath = userConfigPath ?? path.join(cwd, '.nonexistent-user-config.json');
  return {
    io: {
      stdout: {
        write(chunk: string) {
          out += chunk;
          return true;
        },
      },
      stderr: {
        write(chunk: string) {
          err += chunk;
          return true;
        },
      },
      cwd,
      env,
      userConfigPath: isolatedConfigPath,
    },
    getStdout: () => out,
    getStderr: () => err,
  };
}

/**
 * 构造按轮次消费的脚本化假模型，自动应答 `generateTitle` 的标题生成请求而不消耗脚本轮次。
 */
function createScriptedModel(turns: FakeTurn[]): ChatModel {
  let idx = 0;
  return new FakeChatModel((messages: ChatMessage[]) => {
    const first = messages[0];
    if (first?.role === 'system' && contentToText(first.content) === TITLE_SYSTEM_PROMPT) {
      return { content: '测试会话标题' };
    }
    const turn = turns[Math.min(idx, turns.length - 1)];
    idx += 1;
    return turn;
  }, 5);
}

describe('parseRunArgs & 参数校验', () => {
  it('解析完整合法参数与可重复 --workspace / -w', () => {
    const res = parseRunArgs([
      '修复登录校验',
      '--dev',
      '--verify',
      '--json',
      '-w',
      './pkg-a',
      '--workspace',
      './pkg-b',
      '--model',
      'deepseek-flash',
      '--base-url',
      'https://api.example.com/v1',
      '--provider',
      'openai',
      '--preset',
      'deepseek',
      '--api-key',
      'sk-cli',
      '--max-rounds',
      '12',
      '--max-context-tokens',
      '32000',
      '--temperature',
      '0.3',
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.args.prompt).toBe('修复登录校验');
    expect(res.args.mode).toBe('dev');
    expect(res.args.dev).toBe(true);
    expect(res.args.plan).toBe(false);
    expect(res.args.verify).toBe(true);
    expect(res.args.json).toBe(true);
    expect(res.args.workspaces).toEqual(['./pkg-a', './pkg-b']);
    expect(res.args.model).toBe('deepseek-flash');
    expect(res.args.baseURL).toBe('https://api.example.com/v1');
    expect(res.args.provider).toBe('openai');
    expect(res.args.preset).toBe('deepseek');
    expect(res.args.apiKey).toBe('sk-cli');
    expect(res.args.maxToolRounds).toBe(12);
    expect(res.args.maxContextTokens).toBe(32000);
    expect(res.args.temperature).toBe(0.3);
  });

  it('--help 输出用法到 stdout 并返回退出码 0', async () => {
    const ws = makeTempDir();
    const cap = createCapturedIO(ws, {});
    const code = await executeRunCommand(['--help'], cap.io);
    expect(code).toBe(0);
    expect(cap.getStdout()).toContain('codehelm run');
    expect(cap.getStdout()).toBe(RUN_HELP_TEXT);
    expect(cap.getStderr()).toBe('');
  });

  it('--plan 与 --dev 同时传入时冲突报错并返回退出码 2（支持 --json 错误输出）', async () => {
    const ws = makeTempDir();

    const capText = createCapturedIO(ws);
    const codeText = await executeRunCommand(['--plan', '--dev', '重构模块'], capText.io);
    expect(codeText).toBe(2);
    expect(capText.getStdout()).toBe('');
    expect(capText.getStderr()).toContain('--plan');
    expect(capText.getStderr()).toContain('--dev');

    const capJson = createCapturedIO(ws);
    const codeJson = await executeRunCommand(['--plan', '--dev', '--json', '重构模块'], capJson.io);
    expect(codeJson).toBe(2);
    const parsed = JSON.parse(capJson.getStdout()) as { ok: boolean; error: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain('--plan');
    expect(capJson.getStderr()).toBe('');
  });

  it('未知 flag、缺少 <prompt> 或数值越界均返回退出码 2', async () => {
    const ws = makeTempDir();

    const capUnknown = createCapturedIO(ws);
    expect(await executeRunCommand(['--not-a-flag', '你好'], capUnknown.io)).toBe(2);
    expect(capUnknown.getStderr()).toContain('--not-a-flag');

    const capNoPrompt = createCapturedIO(ws);
    expect(await executeRunCommand(['--dev'], capNoPrompt.io)).toBe(2);
    expect(capNoPrompt.getStderr()).toContain('prompt');

    const capBadRounds = createCapturedIO(ws);
    expect(await executeRunCommand(['你好', '--max-rounds', '0'], capBadRounds.io)).toBe(2);
    expect(capBadRounds.getStderr()).toContain('--max-rounds');

    const capBadTemp = createCapturedIO(ws);
    expect(await executeRunCommand(['你好', '--temperature', '2.5'], capBadTemp.io)).toBe(2);
    expect(capBadTemp.getStderr()).toContain('--temperature');

    const capBadCtx = createCapturedIO(ws);
    expect(await executeRunCommand(['你好', '--max-context-tokens', '10'], capBadCtx.io)).toBe(2);
    expect(capBadCtx.getStderr()).toContain('--max-context-tokens');
  });
});

describe('executeRunCommand 模型凭据校验', () => {
  it('未配置 API Key 且非本机回环/假模型时返回退出码 1，绝不静默降级', async () => {
    const ws = makeTempDir();

    const capText = createCapturedIO(ws, {});
    const codeText = await executeRunCommand(['解释一下项目结构'], capText.io);
    expect(codeText).toBe(1);
    expect(capText.getStdout()).toBe('');
    expect(capText.getStderr()).toContain('CODEHELM_API_KEY');
    expect(capText.getStderr()).toContain('codehelm doctor');

    const capJson = createCapturedIO(ws, {});
    const codeJson = await executeRunCommand(['解释一下项目结构', '--json'], capJson.io);
    expect(codeJson).toBe(1);
    const payload = JSON.parse(capJson.getStdout()) as { ok: boolean; error: string };
    expect(payload.ok).toBe(false);
    expect(payload.error).toContain('CODEHELM_API_KEY');
  });

  it('--fake-model 可在零 API Key 离线环境下直接运行并返回 0', async () => {
    const ws = makeTempDir();
    const cap = createCapturedIO(ws, {});
    const code = await executeRunCommand(['你好', '--fake-model'], cap.io);
    expect(code).toBe(0);
    expect(cap.getStdout()).toContain('fake real-agent');
  });
});

describe('executeRunCommand 流式输出与无头安全门控', () => {
  it('默认流式模式：stdout 仅含纯净助手正文（自动补尾换行），工具日志分离至 stderr，轨迹落盘', async () => {
    const ws = makeTempDir();
    fs.writeFileSync(path.join(ws, 'note.txt'), 'HELLO_HARNESS_CONTENT\n', 'utf8');

    const model = createScriptedModel([
      {
        reasoning: '先读取 note.txt',
        toolCalls: [{ id: 'call_1', tool: 'read_file', input: { path: 'note.txt' } }],
        usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
      },
      {
        content: '文件内容是 HELLO_HARNESS_CONTENT',
        usage: { promptTokens: 150, completionTokens: 15, totalTokens: 165 },
      },
    ]);

    const cap = createCapturedIO(ws, {});
    const code = await executeRunCommand(['读取 note.txt 并总结'], cap.io, { model });

    expect(code).toBe(0);
    // stdout 纯净且末尾补齐单个 \n，绝不混入 [tool] 日志
    expect(cap.getStdout()).toBe('文件内容是 HELLO_HARNESS_CONTENT\n');
    expect(cap.getStdout()).not.toContain('[tool]');
    // stderr 包含工具调用摘要
    expect(cap.getStderr()).toContain('[tool] read_file');

    // 验证同核轨迹已落盘到 .codehelm/trajectory/
    const trajDir = path.join(ws, '.codehelm', 'trajectory');
    expect(fs.existsSync(trajDir)).toBe(true);
    const trajFiles = fs.readdirSync(trajDir).filter((f) => f.endsWith('.jsonl'));
    expect(trajFiles.length).toBe(1);
  });

  it('--plan 只读计划模式：产出计划、不修改任何文件、过滤 [计划未批准] 尾注并以退出码 0 结束', async () => {
    const ws = makeTempDir();
    const targetFile = path.join(ws, 'app.ts');
    fs.writeFileSync(targetFile, 'export const version = 1;\n', 'utf8');

    const planMarkdown = '## 改造计划\n1. 分析 app.ts 导出结构\n2. 升级版本号常量并补充单测';
    const model = createScriptedModel([
      {
        toolCalls: [{ id: 'p_1', tool: 'read_file', input: { path: 'app.ts' } }],
      },
      {
        content: planMarkdown,
      },
    ]);

    const capStream = createCapturedIO(ws, {});
    const codeStream = await executeRunCommand(['升级 app.ts', '--plan'], capStream.io, { model });

    expect(codeStream).toBe(0);
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('export const version = 1;\n');
    expect(capStream.getStdout()).toBe(`${planMarkdown}\n`);
    expect(capStream.getStdout()).not.toContain('计划未批准');

    // 再验证 --plan --json 输出结构与 plan 字段
    const modelJson = createScriptedModel([{ content: planMarkdown }]);
    const capJson = createCapturedIO(ws, {});
    const codeJson = await executeRunCommand(
      ['升级 app.ts', '--plan', '--verify', '--json'],
      capJson.io,
      { model: modelJson },
    );
    expect(codeJson).toBe(0);
    const payload = JSON.parse(capJson.getStdout()) as RunJsonPayload;
    expect(payload.ok).toBe(true);
    expect(payload.mode).toBe('plan');
    expect(payload.endReason).toBe('completed');
    expect(payload.plan).toBe(planMarkdown);
    expect(payload.output).not.toContain('计划未批准');
    expect(payload.changedFiles).toBe(0);
    // --plan 模式下不执行后置 --verify
    expect(payload.verify).toBeUndefined();
  });

  it('默认审慎模式（未传 --dev）：无头拦截文件写入与未授权命令，不阻塞 stdin，原文件保持不变', async () => {
    const ws = makeTempDir();
    const targetFile = path.join(ws, 'config.ts');
    fs.writeFileSync(targetFile, 'export const safe = true;\n', 'utf8');

    const model = createScriptedModel([
      {
        toolCalls: [
          {
            id: 'w_1',
            tool: 'write_file',
            input: { path: 'config.ts', content: 'export const safe = false;\n' },
          },
          {
            id: 'b_1',
            tool: 'bash_execute',
            input: { command: 'node -e "process.exit(0)"' },
          },
        ],
      },
      {
        content: '审慎模式下写入与命令已被拦截，未做改动。',
      },
    ]);

    const cap = createCapturedIO(ws, {});
    const code = await executeRunCommand(['修改 config.ts', '--json'], cap.io, { model });

    expect(code).toBe(0);
    // 原文件未被修改
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('export const safe = true;\n');

    const payload = JSON.parse(cap.getStdout()) as RunJsonPayload;
    expect(payload.mode).toBe('cautious');
    expect(payload.changedFiles).toBe(0);
    expect(payload.warnings.some((w) => w.includes('--dev'))).toBe(true);
    expect(payload.warnings.some((w) => w.includes('无头模式已拒绝需人工审批的命令'))).toBe(true);
  });

  it('--dev 模式：自动写盘并记录快照、fail-closed 拦截 protectedPaths 受保护路径、触发 .codehelm/hooks.json', async () => {
    const ws = makeTempDir();
    fs.mkdirSync(path.join(ws, '.codehelm'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'secrets'), { recursive: true });

    const allowedFile = path.join(ws, 'src', 'feature.ts');
    const protectedFile = path.join(ws, 'secrets', 'prod.env');
    fs.writeFileSync(allowedFile, 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(protectedFile, 'SECRET_TOKEN=keep_me\n', 'utf8');

    // 配置受保护路径
    fs.writeFileSync(
      path.join(ws, '.codehelm', 'harness.json'),
      JSON.stringify({
        protectedPaths: ['secrets/**', '*.pem'],
      }),
      'utf8',
    );

    // 配置声明式生命周期钩子（通过安全白名单校验的只读/验证命令）
    fs.writeFileSync(
      path.join(ws, '.codehelm', 'hooks.json'),
      JSON.stringify({
        hooks: [
          {
            name: 'pre-write-check',
            event: 'beforeTool',
            toolMatch: 'write_file',
            command: 'git status --short',
          },
          {
            name: 'post-write-check',
            event: 'afterTool',
            toolMatch: 'write_file',
            command: 'git diff --stat',
          },
          {
            name: 'session-end-audit',
            event: 'onSessionEnd',
            command: 'npm test',
          },
        ],
      }),
      'utf8',
    );

    const executedHookCommands: string[] = [];
    const commandRunner: CommandRunner = async (cmd) => {
      const full = [cmd.command, ...cmd.args].join(' ');
      executedHookCommands.push(full);
      return { exitCode: 0, stdout: 'hook ok', stderr: '' };
    };

    const model = createScriptedModel([
      {
        toolCalls: [
          {
            id: 'dev_w1',
            tool: 'write_file',
            input: { path: 'src/feature.ts', content: 'export const v = 2;\n' },
          },
          {
            id: 'dev_w2',
            tool: 'write_file',
            input: { path: 'secrets/prod.env', content: 'SECRET_TOKEN=overwritten\n' },
          },
        ],
      },
      {
        content: '已完成 src/feature.ts 更新，受保护文件未修改。',
      },
    ]);

    const cap = createCapturedIO(ws, {});
    const code = await executeRunCommand(['更新 feature 与配置', '--dev', '--json'], cap.io, {
      model,
      commandRunner,
    });

    expect(code).toBe(0);
    // 普通路径已自动落盘
    expect(fs.readFileSync(allowedFile, 'utf8')).toBe('export const v = 2;\n');
    // 受保护路径被 fail-closed 拦截，原内容分毫无损
    expect(fs.readFileSync(protectedFile, 'utf8')).toBe('SECRET_TOKEN=keep_me\n');

    const payload = JSON.parse(cap.getStdout()) as RunJsonPayload;
    expect(payload.ok).toBe(true);
    expect(payload.mode).toBe('dev');
    // 只有真正落盘的 1 个文件计入快照
    expect(payload.changedFiles).toBe(1);
    expect(payload.warnings.some((w) => w.includes('已拦截受保护路径写入'))).toBe(true);
    expect(payload.warnings.some((w) => w.includes('secrets/prod.env'))).toBe(true);

    // 验证影子快照已持久化
    const snapIndex = path.join(ws, '.codehelm', 'snapshots', payload.sessionId, 'index.json');
    expect(fs.existsSync(snapIndex)).toBe(true);

    // 验证 .codehelm/hooks.json 的三类钩子均已真实触发
    expect(executedHookCommands.some((c) => c.includes('git status --short'))).toBe(true);
    expect(executedHookCommands.some((c) => c.includes('git diff --stat'))).toBe(true);
    expect(executedHookCommands.some((c) => c.includes('npm test'))).toBe(true);
  });

  it('多根工作区（-w rootA -w rootB）+ --dev：副根命中 protectedPaths 时同样 fail-closed 拦截，TrustStore 白名单命令免审批通过', async () => {
    const rootA = makeTempDir('codehelm-cli-rootA-');
    const rootB = makeTempDir('codehelm-cli-rootB-');
    fs.mkdirSync(path.join(rootA, '.codehelm'), { recursive: true });
    fs.mkdirSync(path.join(rootB, 'secrets'), { recursive: true });
    fs.mkdirSync(path.join(rootB, 'src'), { recursive: true });

    const rootBSecret = path.join(rootB, 'secrets', 'token.txt');
    const rootBOk = path.join(rootB, 'src', 'ok.ts');
    fs.writeFileSync(rootBSecret, 'TOP_SECRET\n', 'utf8');

    fs.writeFileSync(
      path.join(rootA, '.codehelm', 'harness.json'),
      JSON.stringify({ protectedPaths: ['secrets/**'] }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(rootA, '.codehelm', 'trust.json'),
      JSON.stringify({
        version: 1,
        rules: [{ id: 'r1', kind: 'exact', pattern: 'echo TRUSTED_CLI_RUN', createdAt: 1 }],
      }),
      'utf8',
    );

    const ranCommands: string[] = [];
    const commandRunner: CommandRunner = async (cmd) => {
      ranCommands.push([cmd.command, ...cmd.args].join(' '));
      return { exitCode: 0, stdout: 'TRUSTED_CLI_RUN', stderr: '' };
    };

    const model = createScriptedModel([
      {
        toolCalls: [
          {
            id: 'm1',
            tool: 'write_file',
            input: { path: rootBSecret, content: 'HACKED\n' },
          },
          {
            id: 'm2',
            tool: 'write_file',
            input: { path: rootBOk, content: 'export const ok = 1;\n' },
          },
          {
            id: 'm3',
            tool: 'bash_execute',
            input: { command: 'echo TRUSTED_CLI_RUN' },
          },
        ],
      },
      { content: '多根处理完成' },
    ]);

    const cap = createCapturedIO(rootA, {});
    const code = await executeRunCommand(
      ['--prompt', '跨根修改与信任命令', '-w', rootA, '-w', rootB, '--dev', '--json'],
      cap.io,
      { model, commandRunner },
    );

    expect(code).toBe(0);
    expect(fs.readFileSync(rootBSecret, 'utf8')).toBe('TOP_SECRET\n');
    expect(fs.readFileSync(rootBOk, 'utf8')).toBe('export const ok = 1;\n');
    expect(ranCommands.some((c) => c.includes('TRUSTED_CLI_RUN'))).toBe(true);

    const payload = JSON.parse(cap.getStdout()) as RunJsonPayload;
    expect(payload.changedFiles).toBe(1);
    expect(payload.warnings.some((w) => w.includes('已拦截受保护路径写入'))).toBe(true);
  });

  it('模型运行期抛错时返回退出码 1，并在 --json 中如实报告 endReason=error 与 error 信息', async () => {
    const ws = makeTempDir();
    const brokenModel: ChatModel = {
      async chat(messages) {
        const first = messages[0];
        if (first?.role === 'system' && contentToText(first.content) === TITLE_SYSTEM_PROMPT) {
          return { reasoning: '', content: '标题' };
        }
        throw new Error('上游网关返回 502 Bad Gateway');
      },
    };

    const cap = createCapturedIO(ws, {});
    const code = await executeRunCommand(['执行任务', '--json'], cap.io, { model: brokenModel });
    expect(code).toBe(1);
    const payload = JSON.parse(cap.getStdout()) as RunJsonPayload;
    expect(payload.ok).toBe(false);
    expect(payload.endReason).toBe('error');
    expect(payload.error).toContain('502 Bad Gateway');
  });
});

describe('executeRunCommand --verify 与 --json / --ndjson 输出契约', () => {
  it('--verify 校验全部通过时返回退出码 0，并将摘要输出至 stderr（不污染 stdout）', async () => {
    const ws = makeTempDir();
    fs.mkdirSync(path.join(ws, '.codehelm'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, '.codehelm', 'harness.json'),
      JSON.stringify({
        verify: {
          typecheck: 'npx tsc --noEmit',
          test: 'npx vitest run',
        },
      }),
      'utf8',
    );

    const verifyCalls: string[] = [];
    const verifyRunner: CommandRunner = async (cmd) => {
      verifyCalls.push([cmd.command, ...cmd.args].join(' '));
      return { exitCode: 0, stdout: 'all checks green', stderr: '' };
    };

    const model = createScriptedModel([{ content: '修改并准备校验' }]);
    const cap = createCapturedIO(ws, {});
    const code = await executeRunCommand(['检查工程状态', '--dev', '--verify'], cap.io, {
      model,
      verifyRunner,
    });

    expect(code).toBe(0);
    expect(verifyCalls.length).toBe(2);
    expect(cap.getStdout()).toBe('修改并准备校验\n');
    expect(cap.getStderr()).toContain('验证摘要：2/2 通过');
  });

  it('--verify 任一校验失败或无可用校验项时返回退出码 1', async () => {
    const ws = makeTempDir();
    fs.mkdirSync(path.join(ws, '.codehelm'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, '.codehelm', 'harness.json'),
      JSON.stringify({
        verify: {
          typecheck: 'npx tsc --noEmit',
        },
      }),
      'utf8',
    );

    const failingVerifyRunner: CommandRunner = async () => ({
      exitCode: 2,
      stdout: '',
      stderr: 'error TS2322: Type string is not assignable to number',
    });

    const model = createScriptedModel([{ content: '已完成代码调整' }]);
    const capFail = createCapturedIO(ws, {});
    const codeFail = await executeRunCommand(
      ['检查类型', '--dev', '--verify', '--json'],
      capFail.io,
      { model, verifyRunner: failingVerifyRunner },
    );

    expect(codeFail).toBe(1);
    const failPayload = JSON.parse(capFail.getStdout()) as RunJsonPayload;
    expect(failPayload.ok).toBe(false);
    expect(failPayload.endReason).toBe('completed');
    expect(failPayload.verify?.ok).toBe(false);
    expect(failPayload.verify?.digest).toContain('1 项失败');

    // 空工作区（无 harness.json 也无 package.json 等）开启 --verify 同样返回 1
    const emptyWs = makeTempDir();
    const capEmpty = createCapturedIO(emptyWs, {});
    const codeEmpty = await executeRunCommand(['检查空工程', '--verify', '--json'], capEmpty.io, {
      model: createScriptedModel([{ content: '无校验项' }]),
    });
    expect(codeEmpty).toBe(1);
    const emptyPayload = JSON.parse(capEmpty.getStdout()) as RunJsonPayload;
    expect(emptyPayload.ok).toBe(false);
    expect(emptyPayload.verify?.results).toEqual([]);
  });

  it('--json 输出严格单行合法 JSON，准确聚合 toolCalls 与 tokens；--ndjson 逐行输出合法事件流', async () => {
    const ws = makeTempDir();
    fs.writeFileSync(path.join(ws, 'hello.md'), '# Hello\n', 'utf8');

    const makeTwoTurnModel = () =>
      createScriptedModel([
        {
          toolCalls: [{ id: 'c1', tool: 'read_file', input: { path: 'hello.md' } }],
          usage: { promptTokens: 80, completionTokens: 20, totalTokens: 100, cachedTokens: 30 },
        },
        {
          content: '读取成功：标题为 Hello',
          usage: { promptTokens: 110, completionTokens: 10, totalTokens: 120, cachedTokens: 50 },
        },
      ]);

    const capJson = createCapturedIO(ws, {});
    const codeJson = await executeRunCommand(['读 hello.md', '--json'], capJson.io, {
      model: makeTwoTurnModel(),
    });
    expect(codeJson).toBe(0);
    expect(capJson.getStderr()).toBe('');

    const rawOut = capJson.getStdout();
    expect(rawOut.endsWith('\n')).toBe(true);
    const lines = rawOut.trim().split('\n');
    expect(lines.length).toBe(1);

    const parsed = JSON.parse(lines[0]) as RunJsonPayload;
    expect(parsed.ok).toBe(true);
    expect(parsed.mode).toBe('cautious');
    expect(parsed.endReason).toBe('completed');
    expect(parsed.output).toBe('读取成功：标题为 Hello');
    expect(parsed.toolCalls).toBe(1);
    expect(parsed.changedFiles).toBe(0);
    expect(parsed.tokens).toEqual({
      prompt: 190,
      completion: 30,
      total: 220,
      cached: 80,
      estimated: false,
    });
    expect(typeof parsed.durationMs).toBe('number');

    // 验证 --ndjson 模式每行均为合法 JSON 事件
    const capNdjson = createCapturedIO(ws, {});
    const codeNdjson = await executeRunCommand(['读 hello.md', '--ndjson'], capNdjson.io, {
      model: makeTwoTurnModel(),
    });
    expect(codeNdjson).toBe(0);
    const ndLines = capNdjson
      .getStdout()
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { event: string; params: unknown });
    const eventNames = ndLines.map((e) => e.event);
    expect(eventNames).toContain('session.started');
    expect(eventNames).toContain('tool.started');
    expect(eventNames).toContain('tool.executed');
    expect(eventNames).toContain('message.delta');
    expect(eventNames).toContain('session.ended');
  });
});
