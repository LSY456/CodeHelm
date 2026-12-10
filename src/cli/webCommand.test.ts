import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { parseWebCliArgs, resolveDefaultMediaDir } from '../daemon/webRunner';
import type { CliIO } from './runtimeConfig';
import { WEB_HELP_TEXT, executeWebCommand } from './webCommand';

function createBufferIO(overrides: Partial<CliIO> = {}): {
  io: CliIO;
  getStdout: () => string;
  getStderr: () => string;
} {
  let stdout = '';
  let stderr = '';
  const io: CliIO = {
    stdout: {
      write(chunk: string) {
        stdout += chunk;
        return true;
      },
    },
    stderr: {
      write(chunk: string) {
        stderr += chunk;
        return true;
      },
    },
    cwd: overrides.cwd ?? '/workspace/demo-project',
    env: overrides.env ?? {},
    userConfigPath: overrides.userConfigPath,
  };
  return {
    io,
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

describe('codehelm web command (Spec 009)', () => {
  it('outputs usage text and returns 0 on --help / -h without starting server', async () => {
    for (const flag of ['--help', '-h']) {
      const { io, getStdout, getStderr } = createBufferIO();
      const startWeb = vi.fn().mockResolvedValue(undefined);

      const code = await executeWebCommand([flag], io, { startWeb });

      expect(code).toBe(0);
      expect(getStdout()).toBe(WEB_HELP_TEXT);
      expect(getStdout()).toContain('codehelm web');
      expect(getStdout()).toContain('--workspace');
      expect(getStderr()).toBe('');
      expect(startWeb).not.toHaveBeenCalled();
    }
  });

  it('injects ["--workspace", io.cwd, ...argv] when --workspace / -w is omitted', async () => {
    const env = { CODEHELM_API_KEY: 'sk-test' };
    const { io, getStdout, getStderr } = createBufferIO({
      cwd: 'D:\\Projects\\my-app',
      env,
    });
    const startWeb = vi.fn().mockResolvedValue(undefined);

    const code = await executeWebCommand(['--open', '--web-port', '3210'], io, { startWeb });

    expect(code).toBe(0);
    expect(getStdout()).toBe('');
    expect(getStderr()).toBe('');
    expect(startWeb).toHaveBeenCalledTimes(1);
    expect(startWeb).toHaveBeenCalledWith(
      ['--workspace', 'D:\\Projects\\my-app', '--open', '--web-port', '3210'],
      {
        cwd: 'D:\\Projects\\my-app',
        env,
      },
    );
  });

  it('passes through explicit --workspace . --open without duplicating io.cwd', async () => {
    const { io, getStderr } = createBufferIO({ cwd: '/tmp/current' });
    const startWeb = vi.fn().mockResolvedValue(undefined);

    const code = await executeWebCommand(['--workspace', '.', '--open'], io, { startWeb });

    expect(code).toBe(0);
    expect(getStderr()).toBe('');
    expect(startWeb).toHaveBeenCalledTimes(1);
    expect(startWeb).toHaveBeenCalledWith(['--workspace', '.', '--open'], {
      cwd: '/tmp/current',
      env: io.env,
    });
  });

  it('supports -w alias and multiple workspaces without injecting io.cwd', async () => {
    const { io, getStderr } = createBufferIO({ cwd: '/tmp/current' });
    const startWeb = vi.fn().mockResolvedValue(undefined);

    const code = await executeWebCommand(['-w', './pkg-a', '-w', './pkg-b', '--open'], io, {
      startWeb,
    });

    expect(code).toBe(0);
    expect(getStderr()).toBe('');
    expect(startWeb).toHaveBeenCalledWith(['-w', './pkg-a', '-w', './pkg-b', '--open'], {
      cwd: '/tmp/current',
      env: io.env,
    });
  });

  it('returns exit code 2 and writes error to stderr on unknown flags or positional args', async () => {
    for (const badArgs of [['--unknown'], ['--foo=bar'], ['extra-positional']]) {
      const { io, getStdout, getStderr } = createBufferIO();
      const startWeb = vi.fn().mockResolvedValue(undefined);

      const code = await executeWebCommand(badArgs, io, { startWeb });

      expect(code).toBe(2);
      expect(getStdout()).toBe('');
      expect(getStderr()).toContain('未知参数');
      expect(startWeb).not.toHaveBeenCalled();
    }
  });

  it('returns exit code 2 when value-taking flags miss values or have invalid values', async () => {
    const invalidCases = [
      ['--workspace'],
      ['-w'],
      ['--workspace', '--open'],
      ['--api-key'],
      ['--port', 'not-a-port'],
      ['--web-port', '70000'],
      ['--provider', 'gemini'],
      ['--agent', 'invalid'],
    ];

    for (const badArgs of invalidCases) {
      const { io, getStdout, getStderr } = createBufferIO();
      const startWeb = vi.fn().mockResolvedValue(undefined);

      const code = await executeWebCommand(badArgs, io, { startWeb });

      expect(code).toBe(2);
      expect(getStdout()).toBe('');
      expect(getStderr()).toContain('参数错误');
      expect(startWeb).not.toHaveBeenCalled();
    }
  });

  it('returns exit code 1 when underlying startWeb fails at runtime', async () => {
    const { io, getStderr } = createBufferIO();
    const startWeb = vi.fn().mockRejectedValue(new Error('listen EADDRINUSE 127.0.0.1:3210'));

    const code = await executeWebCommand(['--web-port', '3210'], io, { startWeb });

    expect(code).toBe(1);
    expect(getStderr()).toContain('EADDRINUSE');
  });
});

describe('webRunner pure helpers', () => {
  it('parseWebCliArgs parses all supported flags and env token fallback', () => {
    const parsed = parseWebCliArgs(
      [
        '-w',
        './a',
        '--workspace=./b',
        '--port',
        '9100',
        '--web-port',
        '9200',
        '--preset',
        'anthropic',
        '--provider',
        'anthropic',
        '--agent',
        'real',
        '--api-key',
        'sk-ant-123',
        '--fake-model',
        '--open',
      ],
      { CODEHELM_DAEMON_TOKEN: 'env-token-xyz' },
    );

    expect(parsed).toMatchObject({
      help: false,
      workspaces: ['./a', './b'],
      port: 9100,
      webPort: 9200,
      preset: 'anthropic',
      presetExplicit: true,
      provider: 'anthropic',
      providerExplicit: true,
      agent: 'real',
      apiKey: 'sk-ant-123',
      token: 'env-token-xyz',
      fakeModel: true,
      openBrowser: true,
    });
  });

  it('resolveDefaultMediaDir locates index.html in both out/web and ../web (for out/cli)', () => {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-web-media-test-'));
    try {
      const outWeb = path.join(tmpOut, 'web');
      const outCli = path.join(tmpOut, 'cli');
      fs.mkdirSync(outWeb, { recursive: true });
      fs.mkdirSync(outCli, { recursive: true });
      fs.writeFileSync(path.join(outWeb, 'index.html'), '<!doctype html>', 'utf8');

      expect(resolveDefaultMediaDir(outWeb)).toBe(outWeb);
      expect(resolveDefaultMediaDir(outCli)).toBe(outWeb);
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });
});
