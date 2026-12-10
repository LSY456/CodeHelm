import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VSD_CODEHELM_VERSION } from '../../shared/version';
import { FakeChatModel } from '../daemon/model';
import { runCli } from './index';
import { describeApiKeySource, resolveCliModelConfig, type CliIO } from './runtimeConfig';

function createBufferIO(
  cwd: string,
  env: NodeJS.ProcessEnv = {},
): {
  io: CliIO;
  stdout: () => string;
  stderr: () => string;
} {
  let out = '';
  let err = '';
  return {
    io: {
      stdout: {
        write(chunk: string) {
          out += chunk;
        },
      },
      stderr: {
        write(chunk: string) {
          err += chunk;
        },
      },
      cwd,
      env,
    },
    stdout: () => out,
    stderr: () => err,
  };
}

describe('CodeHelm Unified CLI Router & RuntimeConfig (Spec 009)', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-cli-router-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('无参数与 --help / -h 均输出顶层帮助并返回 0', async () => {
    const cwd = makeTempDir();
    for (const argv of [[], ['--help'], ['-h'], ['help']]) {
      const buf = createBufferIO(cwd);
      const code = await runCli(argv, buf.io);
      expect(code).toBe(0);
      expect(buf.stdout()).toContain('codehelm <命令> [选项]');
      expect(buf.stdout()).toContain('web');
      expect(buf.stdout()).toContain('run');
      expect(buf.stdout()).toContain('doctor');
      expect(buf.stderr()).toBe('');
    }
  });

  it('help <web|run|doctor> 精确输出各子命令帮助，未知主题返回 2', async () => {
    const cwd = makeTempDir();

    const webHelp = createBufferIO(cwd);
    expect(await runCli(['help', 'web'], webHelp.io)).toBe(0);
    expect(webHelp.stdout()).toContain('--open');

    const runHelp = createBufferIO(cwd);
    expect(await runCli(['help', 'run'], runHelp.io)).toBe(0);
    expect(runHelp.stdout()).toContain('--verify');

    const docHelp = createBufferIO(cwd);
    expect(await runCli(['help', 'doctor'], docHelp.io)).toBe(0);
    expect(docHelp.stdout()).toContain('--offline');

    const badHelp = createBufferIO(cwd);
    expect(await runCli(['help', 'unknown'], badHelp.io)).toBe(2);
    expect(badHelp.stderr()).toContain('未知帮助主题');
  });

  it('--version / -v / version 输出统一版本号并返回 0', async () => {
    const cwd = makeTempDir();
    for (const flag of ['--version', '-v', 'version']) {
      const buf = createBufferIO(cwd);
      const code = await runCli([flag], buf.io);
      expect(code).toBe(0);
      expect(buf.stdout().trim()).toBe(`codehelm v${VSD_CODEHELM_VERSION}`);
    }
  });

  it('未知子命令与未知顶层选项返回退出码 2', async () => {
    const cwd = makeTempDir();
    const unknownCmd = createBufferIO(cwd);
    expect(await runCli(['deploy'], unknownCmd.io)).toBe(2);
    expect(unknownCmd.stderr()).toContain('未知命令：deploy');

    const unknownOpt = createBufferIO(cwd);
    expect(await runCli(['--bogus'], unknownOpt.io)).toBe(2);
    expect(unknownOpt.stderr()).toContain('未知全局选项：--bogus');
  });

  it('顶层正确路由到 web / run / doctor 子命令', async () => {
    const cwd = makeTempDir();

    const startWeb = vi.fn().mockResolvedValue(undefined);
    const webBuf = createBufferIO(cwd);
    expect(await runCli(['web', '--open'], webBuf.io, { web: { startWeb } })).toBe(0);
    expect(startWeb).toHaveBeenCalledWith(['--workspace', cwd, '--open'], {
      cwd,
      env: {},
    });

    const runBuf = createBufferIO(cwd);
    const fakeModel = new FakeChatModel(() => ({ content: 'CLI 路由连通正常' }));
    expect(
      await runCli(['run', '你好', '--json'], runBuf.io, {
        run: { model: fakeModel },
      }),
    ).toBe(0);
    const parsedRun = JSON.parse(runBuf.stdout());
    expect(parsedRun.ok).toBe(true);
    expect(parsedRun.output).toContain('CLI 路由连通正常');

    const docBuf = createBufferIO(cwd);
    const docCode = await runCli(['doctor', '--offline', '--json'], docBuf.io, {
      doctor: {
        gitExec: () => ({ status: 0, stdout: 'true\n', stderr: '' }),
      },
    });
    expect(docCode).toBe(0);
    const parsedDoc = JSON.parse(docBuf.stdout());
    expect(parsedDoc.ok).toBe(true);
    expect(parsedDoc.checks).toHaveLength(5);
  });

  it('resolveCliModelConfig 遵循 CLI > 环境变量 > ~/.codehelm/config.json > 预设优先级且零明文泄露', () => {
    const dir = makeTempDir();
    const cfgFile = path.join(dir, 'config.json');
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        apiKey: 'sk-user-secret-12345',
        model: 'deepseek-v4-pro',
        baseURL: 'https://api.deepseek.com/v1',
        provider: 'openai',
      }),
      'utf8',
    );

    const fromUser = resolveCliModelConfig({}, { env: {}, userConfigPath: cfgFile });
    expect(fromUser.apiKey).toBe('sk-user-secret-12345');
    expect(fromUser.apiKeySource).toBe('user-config');
    expect(fromUser.model).toBe('deepseek-v4-pro');
    expect(describeApiKeySource(fromUser)).not.toContain('sk-user-secret-12345');

    const fromEnv = resolveCliModelConfig(
      {},
      {
        env: { CODEHELM_API_KEY: 'sk-env-secret-999', CODEHELM_MODEL: 'qwen-coder-plus' },
        userConfigPath: cfgFile,
      },
    );
    expect(fromEnv.apiKey).toBe('sk-env-secret-999');
    expect(fromEnv.apiKeySource).toBe('env');
    expect(fromEnv.model).toBe('qwen-coder-plus');
    expect(describeApiKeySource(fromEnv)).not.toContain('sk-env-secret-999');

    const fromCli = resolveCliModelConfig(
      { apiKey: 'sk-cli-override', preset: 'ollama' },
      {
        env: { CODEHELM_API_KEY: 'sk-env-secret-999' },
        userConfigPath: cfgFile,
      },
    );
    expect(fromCli.apiKey).toBe('sk-cli-override');
    expect(fromCli.apiKeySource).toBe('cli');
    expect(describeApiKeySource(fromCli)).not.toContain('sk-cli-override');

    const ollamaNoKey = resolveCliModelConfig(
      { baseURL: 'http://127.0.0.1:11434/v1' },
      { env: {}, userConfigPath: path.join(dir, 'nonexistent.json') },
    );
    expect(ollamaNoKey.isLoopback).toBe(true);
    expect(ollamaNoKey.canRunRealModel).toBe(true);
    expect(describeApiKeySource(ollamaNoKey)).toContain('免 Key');
  });
});
