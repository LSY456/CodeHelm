/**
 * `.dsh/` 自守忽略（P0-3）验证。
 *
 * 要钉住的核心行为：**只有名为 `.dsh` 的目录才写 `.gitignore`** —— 这个函数被复用在
 * "建 history.json 所在目录"这类场景，给任意临时目录塞忽略文件是越界。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DSH_DIR_NAME,
  DSH_GITIGNORE_CONTENT,
  dshDirPath,
  ensureDshDir,
  hardenDshDirAcl,
} from './dshDir';

let base: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dshdir-'));
});

afterEach(() => {
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe('ensureDshDir：.dsh 的自我封闭', () => {
  it('创建 .dsh 时写出 .gitignore，内容是一行 `*`（整个目录不进版本库）', () => {
    const dir = dshDirPath(base);
    ensureDshDir(dir);

    expect(fs.existsSync(dir)).toBe(true);
    const ignore = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
    // 关键行：`*` 必须是真实生效的规则行（不是被注释掉的样子）
    expect(ignore.split(/\r?\n/)).toContain('*');
    expect(ignore).toBe(DSH_GITIGNORE_CONTENT);
  });

  it('目录名不是 .dsh 时不写 .gitignore（只建目录）', () => {
    const dir = path.join(base, 'nested', 'dir');
    ensureDshDir(dir);

    expect(fs.existsSync(dir)).toBe(true);
    expect(fs.existsSync(path.join(dir, '.gitignore'))).toBe(false);
  });

  it('已存在的 .gitignore 不被覆盖（用户可能自己加过规则）', () => {
    const dir = dshDirPath(base);
    ensureDshDir(dir);
    const ignore = path.join(dir, '.gitignore');
    fs.writeFileSync(ignore, 'custom-rule\n');

    ensureDshDir(dir);
    expect(fs.readFileSync(ignore, 'utf8')).toBe('custom-rule\n');
  });

  it('幂等：重复调用不报错、目录保持可用', () => {
    const dir = dshDirPath(base);
    ensureDshDir(dir);
    ensureDshDir(dir);
    expect(fs.existsSync(path.join(dir, '.gitignore'))).toBe(true);
  });

  it('目录不可建（父路径是文件）时不抛错，也不影响调用方', () => {
    const blocker = path.join(base, 'blocker');
    fs.writeFileSync(blocker, 'x');
    expect(() => ensureDshDir(path.join(blocker, DSH_DIR_NAME))).not.toThrow();
  });
});

/**
 * Windows 上没有文件模式：`mode: 0o600` 只切只读位，碰不到 DACL。
 * 所以"0600"这句话在 Windows 上靠的是这里改 ACL，参数一错就等于什么都没做。
 */
describe('hardenDshDirAcl：Windows 上真改 DACL', () => {
  it('非 Windows 直接跳过（POSIX 的 0o700 已经是真权限位）', () => {
    const calls: string[][] = [];
    const result = hardenDshDirAcl(path.join(base, '.dsh'), {
      platform: 'linux',
      run: (_file, args) => calls.push([...args]),
    });
    expect(result).toBe('skipped');
    expect(calls).toHaveLength(0);
  });

  it('Windows：去继承、只授权属主 + SYSTEM + Administrators，且**不带 /T**', () => {
    const calls: { file: string; args: string[] }[] = [];
    const result = hardenDshDirAcl(path.join(base, '.dsh'), {
      platform: 'win32',
      user: 'PC\\alice',
      run: (file, args) => calls.push({ file, args: [...args] }),
    });

    expect(result).toBe('done');
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe('icacls');
    const args = calls[0].args;
    expect(args).toContain('/inheritance:r');
    expect(args).toContain('PC\\alice:F');
    expect(args).toContain('PC\\alice:(OI)(CI)F');
    // 用 SID 而不是名字：多语言 Windows 上 BUILTIN\Administrators 会被本地化
    expect(args).toContain('*S-1-5-32-544:(OI)(CI)F');
    expect(args).toContain('*S-1-5-18:(OI)(CI)F');
    // 回归点：带 /T 时 (OI)(CI) 会把既有子文件的 ACE 清空，之后属主自己读也是 EPERM（实测）
    expect(args).not.toContain('/T');
  });

  it('同一目录只起一次 icacls；大小写不同算同一目录（Windows 路径不区分大小写）', () => {
    let runs = 0;
    const dir = path.join(base, 'once', '.dsh');
    const opts = {
      platform: 'win32' as const,
      user: 'PC\\alice',
      run: () => {
        runs++;
      },
    };

    expect(hardenDshDirAcl(dir, opts)).toBe('done');
    expect(hardenDshDirAcl(dir.toUpperCase(), opts)).toBe('cached');
    expect(runs).toBe(1);
  });

  it('icacls 失败（组策略禁用 / FAT 不支持 ACL）不抛错，降级为 failed 并只警告一次', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const dir = path.join(base, 'denied', '.dsh');
      const opts = {
        platform: 'win32' as const,
        user: 'PC\\alice',
        run: () => {
          throw new Error('Access is denied.');
        },
      };
      expect(hardenDshDirAcl(dir, opts)).toBe('failed');
      // 第二次不会再试、也不会再刷一行
      expect(hardenDshDirAcl(dir, opts)).toBe('cached');
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('取不到用户名时跳过 —— 不能假装收紧成功', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const calls: string[][] = [];
    try {
      const result = hardenDshDirAcl(path.join(base, 'nouser', '.dsh'), {
        platform: 'win32',
        user: '',
        run: (_file, args) => calls.push([...args]),
      });
      expect(result).toBe('skipped');
      expect(calls).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it.runIf(process.platform === 'win32')('ensureDshDir 确实调了收紧（第二次必为 cached）', () => {
    const dir = dshDirPath(base);
    ensureDshDir(dir);
    // 没被 ensureDshDir 处理过的目录，这里会再跑一次 → 返回 'done'（本机 icacls 可用时）
    expect(hardenDshDirAcl(dir)).not.toBe('done');
  });
});
