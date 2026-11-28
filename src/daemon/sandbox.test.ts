import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BwrapSandbox, confineCwd, detectSandbox, ProcessSandbox, sanitizeEnv } from './sandbox';

function tempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-sb-'));
}

describe('sanitizeEnv', () => {
  it('仅保留白名单环境变量，剥离 token 与密钥', () => {
    const env = sanitizeEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/u',
      SystemRoot: 'C:\\Windows',
      CODEHELM_DAEMON_TOKEN: 'secret-token',
      DEEPSEEK_API_KEY: 'sk-deep-secret',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      OPENAI_API_KEY: 'sk-open-secret',
      MY_APP_SECRET: 'x',
    });

    expect(env.PATH).toBe('/usr/bin:/bin');
    expect(env.HOME).toBe('/home/u');
    expect(env.SystemRoot).toBe('C:\\Windows');
    // 敏感项必须被剥离
    expect(env.CODEHELM_DAEMON_TOKEN).toBeUndefined();
    expect(env.DEEPSEEK_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.MY_APP_SECRET).toBeUndefined();
  });
});

/**
 * 大小写：Windows 的环境变量名不区分大小写，系统里真实写法并不统一
 * （注册表默认 `Path`，本机 `process.env` 里则是 `SYSTEMROOT`），
 * 而白名单写的是规范名。按原样比对会把写错大小写的那条静默丢掉 ——
 * 最要命的是 PATH：沙箱子进程找不到 git / node / npm。
 *
 * 这里注入 platform，是为了让 Windows 分支在 ubuntu 的 CI 上也能被覆盖。
 */
describe('sanitizeEnv 大小写处理', () => {
  it('Windows：键名大小写与白名单不一致时仍然保留', () => {
    const env = sanitizeEnv(
      {
        Path: 'C:\\Windows\\system32',
        SYSTEMROOT: 'C:\\Windows',
        ComSpec: 'C:\\Windows\\system32\\cmd.exe',
      },
      'win32',
    );

    expect(env.Path).toBe('C:\\Windows\\system32');
    expect(env.SYSTEMROOT).toBe('C:\\Windows');
    expect(env.ComSpec).toBe('C:\\Windows\\system32\\cmd.exe');
  });

  it('Windows：键名保持调用方给的原样，过滤不等于重命名', () => {
    const env = sanitizeEnv({ Path: 'C:\\bin' }, 'win32');
    expect(Object.keys(env)).toEqual(['Path']);
  });

  it('Windows：忽略大小写不等于放宽白名单，敏感项照样剥离', () => {
    const env = sanitizeEnv(
      { CODEHELM_DAEMON_TOKEN: 't', deepseek_api_key: 'k', my_app_secret: 'x', Path: 'C:\\bin' },
      'win32',
    );
    expect(Object.keys(env)).toEqual(['Path']);
  });

  it('POSIX：仍严格区分大小写（`Path` 是另一个变量，不能改名混进来）', () => {
    const env = sanitizeEnv({ Path: '/evil', PATH: '/usr/bin:/bin' }, 'linux');
    expect(env.PATH).toBe('/usr/bin:/bin');
    expect(env.Path).toBeUndefined();
  });
});

describe('confineCwd', () => {
  it('空值与越界路径回退工作区根，工作区内路径保留', () => {
    const ws = tempWorkspace();
    const inside = path.join(ws, 'sub');
    fs.mkdirSync(inside, { recursive: true });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-out-'));
    try {
      expect(confineCwd('', ws)).toBe(ws);
      expect(confineCwd(inside, ws)).toBe(inside); // 工作区内保留（realpath）
      expect(confineCwd(outside, ws)).toBe(ws); // 越界回退
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it('多根：cwd 落在任一文件夹内都保留，越界才回退主根', () => {
    const a = tempWorkspace();
    const b = tempWorkspace();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-out-'));
    try {
      const inB = path.join(b, 'sub');
      fs.mkdirSync(inB, { recursive: true });
      // 落在第二个根里必须保留 —— 只看主根的话，用户在第二个文件夹里跑命令会被悄悄换目录
      expect(confineCwd(inB, [a, b])).toBe(fs.realpathSync(inB));
      // 越界回退**主根**，而不是"上一次命中的根"：后者会让失败在下次调用里变成另一个目录
      expect(confineCwd(outside, [a, b])).toBe(a);
      expect(confineCwd('', [a, b])).toBe(a);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
      fs.rmSync(a, { recursive: true, force: true });
      fs.rmSync(b, { recursive: true, force: true });
    }
  });
});

describe('ProcessSandbox', () => {
  it('prepare 产出显式 shell 二分、cwd 受约束且环境已清洗', () => {
    const ws = tempWorkspace();
    const sb = new ProcessSandbox({ workspaceRoot: ws });
    const spec = sb.prepare('echo hi', ws);
    try {
      expect(spec.shell).toBe(false);
      expect(spec.cwd).toBe(ws);
      expect(spec.env.CODEHELM_DAEMON_TOKEN).toBeUndefined();
      expect(spec.env.PATH).toBeDefined();
      if (process.platform === 'win32') {
        expect(spec.command.toLowerCase()).toContain('cmd.exe');
        expect(spec.args).toEqual(['/d', '/s', '/c', 'echo hi']);
      } else {
        expect(spec.command).toBe('/bin/sh');
        expect(spec.args).toEqual(['-c', 'echo hi']);
      }
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('BwrapSandbox', () => {
  it('prepare 用 bwrap 命名空间隔离包住命令（只读根 + 工作区可写 + 干净环境）', () => {
    const ws = '/workspace';
    const sb = new BwrapSandbox({ workspaceRoot: ws });
    const spec = sb.prepare('rm -rf x', ws);

    expect(spec.command).toBe('bwrap');
    expect(spec.args).toContain('--unshare-all');
    expect(spec.args).toContain('--die-with-parent');
    expect(spec.args).toContain('--ro-bind');
    expect(spec.args).toContain('--clearenv');
    // 工作区目录以可写 bind 暴露
    expect(spec.args[spec.args.indexOf('--bind') + 1]).toBe(ws);
    // 末尾是 /bin/sh -c <command>
    expect(spec.args.slice(-3)).toEqual(['/bin/sh', '-c', 'rm -rf x']);
    expect(spec.env).toEqual({});
  });

  it('tmpfs /tmp 必须排在 bind 工作区之前（否则工作区被盖掉、--chdir 必失败）', () => {
    // bwrap 按参数顺序挂载、后者覆盖前者。先 bind 工作区再 tmpfs /tmp 的话，
    // 工作区会被空 tmpfs 整块盖掉；工作区恰在 /tmp 下（CI 的 smoke 临时目录就是
    // /tmp/codehelm-smoke-XXXX）时，bwrap 报 `Can't chdir to /tmp/…: No such file or directory`。
    const sb = new BwrapSandbox({ workspaceRoot: '/tmp/codehelm-smoke-abc123' });
    const spec = sb.prepare('echo hi', '/tmp/codehelm-smoke-abc123');

    const tmpfsAt = spec.args.indexOf('--tmpfs');
    const bindAt = spec.args.indexOf('--bind');
    const chdirAt = spec.args.indexOf('--chdir');

    expect(tmpfsAt).toBeGreaterThan(-1);
    expect(bindAt).toBeGreaterThan(-1);
    expect(tmpfsAt).toBeLessThan(bindAt);
    // chdir 指向的目录在 bind 之后才存在，所以必须排在 bind 之后
    expect(chdirAt).toBeGreaterThan(bindAt);
  });
});

describe('detectSandbox', () => {
  it('非 Linux 平台降级为应用层兜底并告警', () => {
    const d = detectSandbox('/ws', { platform: 'win32' });
    expect(d.sandbox).toBeInstanceOf(ProcessSandbox);
    expect(d.warnings.length).toBeGreaterThan(0);
    expect(d.warnings[0]).toContain('应用层加固');
  });

  it('Linux + bwrap 可用时启用 BwrapSandbox（无告警）', () => {
    const d = detectSandbox('/ws', { platform: 'linux', hasBwrap: () => true });
    expect(d.sandbox).toBeInstanceOf(BwrapSandbox);
    expect((d.sandbox as BwrapSandbox).kind).toBe('bwrap');
    expect(d.warnings).toEqual([]);
  });

  it('Linux 但 bwrap 缺失时降级为应用层兜底并告警', () => {
    const d = detectSandbox('/ws', { platform: 'linux', hasBwrap: () => false });
    expect(d.sandbox).toBeInstanceOf(ProcessSandbox);
    expect(d.warnings.length).toBeGreaterThan(0);
    expect(d.warnings[0]).toContain('bubblewrap');
  });
});
