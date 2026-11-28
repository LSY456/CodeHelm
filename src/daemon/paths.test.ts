import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  assertPathInside,
  assertPathInsideAny,
  canonicalizeTarget,
  hasWindowsAds,
  hasWindowsDosDevice,
  isPathInside,
  pathKey,
} from './paths';

describe('pathKey（P0-1 覆盖层键归一）', () => {
  const p = path.resolve('/workspace/project/src/a.ts');

  it('绝对化：相对路径折叠为绝对路径', () => {
    expect(pathKey('src/a.ts')).toBe(pathKey(path.resolve('src/a.ts')));
  });

  it('折叠 .. 与重复分隔符：不同写法得到同一键', () => {
    expect(pathKey('/workspace/project/src/../src/a.ts')).toBe(pathKey(p));
    expect(pathKey('/workspace/project//src///a.ts')).toBe(pathKey(p));
  });

  it('Windows 忽略大小写（同一文件的大小写差异不应漏配）', () => {
    if (process.platform !== 'win32') return;
    expect(pathKey('C:\\Work\\A.ts')).toBe(pathKey('c:\\work\\a.ts'));
  });

  it('Linux 大小写敏感（不误合并两个不同文件）', () => {
    if (process.platform === 'win32') return;
    expect(pathKey('/w/A.ts')).not.toBe(pathKey('/w/a.ts'));
  });
});

describe('isPathInside 词法护栏', () => {
  const root = path.resolve('/workspace/project');

  it('目标等于根目录：允许', () => {
    expect(isPathInside(root, root)).toBe(true);
  });

  it('根目录内子路径：允许', () => {
    expect(isPathInside(root, path.join(root, 'src', 'a.ts'))).toBe(true);
  });

  it('兄弟目录：拒绝', () => {
    expect(isPathInside(root, path.join(path.dirname(root), 'other', 'b.ts'))).toBe(false);
  });

  it('`..` 逃逸：拒绝', () => {
    expect(isPathInside(root, path.join(root, '..', 'secret.txt'))).toBe(false);
  });

  it('同名前缀目录：拒绝（/a/b vs /a/bc）', () => {
    expect(isPathInside(path.resolve('/a/b'), path.resolve('/a/bc/file.txt'))).toBe(false);
  });
});

describe('assertPathInside canonical 护栏（防符号链接/联结逃逸）', () => {
  let root = '';
  let outside = '';
  let symlinkSupported = false;

  beforeAll(() => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-paths-'));
    root = path.join(base, 'workspace');
    outside = path.join(base, 'outside');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOPSECRET', 'utf8');
    fs.writeFileSync(path.join(root, 'inside.txt'), 'ok', 'utf8');

    // 探测本机是否允许建符号链接（Windows 需 Developer Mode / 管理员，junction 目录链接通常免提权）
    try {
      fs.symlinkSync(outside, path.join(root, 'link-out'), 'junction');
      symlinkSupported = true;
    } catch {
      symlinkSupported = false;
    }
  });

  afterAll(() => {
    try {
      fs.rmSync(path.dirname(root), { recursive: true, force: true });
    } catch {
      /* 忽略 */
    }
  });

  it('工作区内现有文件：返回 canonical 绝对路径', () => {
    const target = path.join(root, 'inside.txt');
    const resolved = assertPathInside(root, target);
    expect(resolved).toBe(fs.realpathSync(target));
  });

  it('工作区内不存在的写入目标：返回 canonical 父目录 + 相对名', () => {
    const resolved = assertPathInside(root, path.join(root, 'nested', 'new.txt'));
    expect(resolved).toBe(path.join(fs.realpathSync(root), 'nested', 'new.txt'));
  });

  it('越界：抛 PathError(-32012)', () => {
    expect(() => assertPathInside(root, path.join(outside, 'secret.txt'))).toThrow();
    try {
      assertPathInside(root, path.join(outside, 'secret.txt'));
      expect.unreachable('应当抛出异常');
    } catch (err) {
      expect((err as { code?: number }).code).toBe(-32012);
    }
  });

  it('`..` 逃逸：抛 PathError(-32012)', () => {
    expect(() => assertPathInside(root, path.join(root, '..', 'secret.txt'))).toThrow();
  });

  it('符号链接/联结逃逸：工作区内链接指向外部，须拒绝', (ctx) => {
    if (!symlinkSupported) {
      ctx.skip();
      return;
    }
    const linkToSecret = path.join(root, 'link-out', 'secret.txt');
    expect(() => assertPathInside(root, linkToSecret)).toThrow();
    try {
      assertPathInside(root, linkToSecret);
      expect.unreachable('应当抛出异常');
    } catch (err) {
      expect((err as { code?: number }).code).toBe(-32012);
    }
  });

  it('相对路径按工作区根解析（daemon 的 cwd 未必等于工作区根）', () => {
    // 模型天然会写 `.` / `src` 这类相对路径；若按 daemon 进程的 cwd 解析，会被误判"路径越界"，
    // 逼模型改用需要审批的 bash_execute 去列目录 —— 真实会话实测：8 轮工具预算全耗在
    // "先把目录列出来"上，最后没有轮次留给结论，会话以 completed 静默收场。
    expect(assertPathInside(root, '.')).toBe(fs.realpathSync(root));
    expect(assertPathInside(root, './')).toBe(fs.realpathSync(root));
    expect(assertPathInside(root, 'inside.txt')).toBe(
      fs.realpathSync(path.join(root, 'inside.txt')),
    );
    expect(assertPathInside(root, 'src')).toBe(path.join(fs.realpathSync(root), 'src'));
  });

  it('相对路径的 `..` 逃逸仍被拒绝（放宽相对路径 ≠ 放宽护栏）', () => {
    expect(() => assertPathInside(root, path.join('..', 'secret.txt'))).toThrow();
    expect(() => assertPathInside(root, path.join('src', '..', '..', 'secret.txt'))).toThrow();
  });

  it('相对路径指向工作区内的符号链接逃逸：仍被拒绝', (ctx) => {
    if (!symlinkSupported) {
      ctx.skip();
      return;
    }
    expect(() => assertPathInside(root, path.join('link-out', 'secret.txt'))).toThrow();
  });
});

/**
 * Windows 备用数据流（ADS）检测。
 *
 * 这组用例刻意**不判平台**：`hasWindowsAds()` 是纯字符串判定，Linux 上跑同一批样本
 * 才算真的验过这条规则 —— 否则它只在「CI 里那个 Windows job」里成立。
 * 核心样本是 **UNC 路径下的 ADS**：旧逻辑要求「第一个冒号在 index 1」，
 * 而 UNC 路径永远不满足这个前提，整条检查因此被静默跳过。
 */
describe('hasWindowsAds（Windows 备用数据流检测）', () => {
  it('普通盘符路径：不算 ADS', () => {
    expect(hasWindowsAds('C:\\repo\\a.txt')).toBe(false);
    expect(hasWindowsAds('d:/repo/a.txt')).toBe(false);
  });

  it('盘符路径带 ADS：拒绝', () => {
    expect(hasWindowsAds('C:\\repo\\a.txt:hidden')).toBe(true);
    expect(hasWindowsAds('C:\\repo\\a.txt:$DATA')).toBe(true);
  });

  it('UNC 路径本身不含冒号：放行', () => {
    expect(hasWindowsAds('\\\\localhost\\c$\\repo\\a.txt')).toBe(false);
    expect(hasWindowsAds('\\\\server\\share\\a.txt')).toBe(false);
  });

  it('UNC 路径带 ADS：拒绝（旧写法在这里完全失效）', () => {
    expect(hasWindowsAds('\\\\localhost\\c$\\repo\\a.txt:hidden')).toBe(true);
    expect(hasWindowsAds('\\\\server\\share\\a.txt:$DATA')).toBe(true);
  });

  it('长路径命名空间 `\\\\?\\` 不被误伤，但它内部的 ADS 仍被拒绝', () => {
    expect(hasWindowsAds('\\\\?\\C:\\repo\\a.txt')).toBe(false);
    expect(hasWindowsAds('\\\\?\\C:\\repo\\a.txt:hidden')).toBe(true);
    // `\\?\UNC\server\share` 剥掉前缀后没有盘符，也不含冒号
    expect(hasWindowsAds('\\\\?\\UNC\\server\\share\\a.txt')).toBe(false);
  });

  it('设备命名空间 `\\\\.\\` 同理', () => {
    expect(hasWindowsAds('\\\\.\\C:\\repo\\a.txt')).toBe(false);
    expect(hasWindowsAds('\\\\.\\C:\\repo\\a.txt:hidden')).toBe(true);
  });

  it('盘符相对路径 `C:foo` 不是合法绝对路径：拒绝', () => {
    expect(hasWindowsAds('C:a.txt')).toBe(true);
  });

  it('不含冒号的路径一律放行（POSIX 路径不会被误伤）', () => {
    expect(hasWindowsAds('/repo/a.txt')).toBe(false);
    expect(hasWindowsAds('repo\\a.txt')).toBe(false);
    expect(hasWindowsAds('.')).toBe(false);
  });

  it('UNC + ADS 在护栏入口就抛 -32012，不会走到文件系统', (ctx) => {
    // 判定发生在 existsSync 之前，所以这条路径既不依赖文件存在，也不会去连那台 SMB 主机 ——
    // 这正是「拦得住」的关键：若先探存在性，攻击者用一条不存在的 UNC 就能区分拦截与放行。
    if (process.platform !== 'win32') {
      ctx.skip();
      return;
    }
    try {
      canonicalizeTarget('\\\\localhost\\c$\\repo\\a.txt:hidden');
      expect.unreachable('应当抛出异常');
    } catch (err) {
      expect((err as { code?: number }).code).toBe(-32012);
      expect((err as Error).message).toContain('备用数据流');
    }
  });
});

/**
 * Windows 保留设备名拦截。
 *
 * 同样是纯字符串判定，Linux 上跑同一批样本；真正「抛 -32012」的那一条按平台分工。
 *
 * 这组的重点是钉住**拦什么、不拦什么**。实测（Windows 11 + Node 22）：
 *  - 裸名 `CON`/`NUL`/`COM1` 由 Node 创建出来是字面文件，但 cmd 的 `del` 与 PowerShell 的
 *    `Remove-Item` 都删不掉 —— 放行等于允许在工作区里制造用户清理不掉的垃圾；
 *  - 带扩展名的 `con.txt`/`nul.log` 是**普通文件**（建、读、删都正常），拦下来纯属误伤；
 *  - 读取不会挂起、写入不会被黑洞吞掉，「挂起」只发生在 shell 层的 `type CON`。
 * 因此正则只认裸名，且不出现 `(\..*)?`。
 */
describe('hasWindowsDosDevice（Windows 保留设备名）', () => {
  it('裸设备名：拒绝（大小写不敏感）', () => {
    expect(hasWindowsDosDevice('C:\\repo\\CON')).toBe(true);
    expect(hasWindowsDosDevice('C:\\repo\\con')).toBe(true);
    expect(hasWindowsDosDevice('D:/repo/Nul')).toBe(true);
    expect(hasWindowsDosDevice('C:\\repo\\PRN')).toBe(true);
    expect(hasWindowsDosDevice('C:\\repo\\AUX')).toBe(true);
  });

  it('COM1-9 / LPT1-9 与控制台句柄名：拒绝', () => {
    expect(hasWindowsDosDevice('C:\\repo\\COM1')).toBe(true);
    expect(hasWindowsDosDevice('C:\\repo\\com9')).toBe(true);
    expect(hasWindowsDosDevice('C:\\repo\\LPT1')).toBe(true);
    expect(hasWindowsDosDevice('C:\\repo\\CONIN$')).toBe(true);
    expect(hasWindowsDosDevice('C:\\repo\\CONOUT$')).toBe(true);
  });

  it('目录层是设备名同样拒绝', () => {
    expect(hasWindowsDosDevice('D:\\proj\\aux\\a.txt')).toBe(true);
    expect(hasWindowsDosDevice('\\\\server\\share\\NUL\\a.txt')).toBe(true);
  });

  it('尾点 / 尾空格写法：拒绝（Win32 会吃掉它们）', () => {
    expect(hasWindowsDosDevice('C:\\repo\\CON.')).toBe(true);
    expect(hasWindowsDosDevice('C:\\repo\\CON ')).toBe(true);
  });

  it('带扩展名的同名写法：放行（实测就是普通文件）', () => {
    expect(hasWindowsDosDevice('C:\\repo\\con.txt')).toBe(false);
    expect(hasWindowsDosDevice('C:\\repo\\nul.log')).toBe(false);
    expect(hasWindowsDosDevice('C:\\repo\\com1.bak')).toBe(false);
    expect(hasWindowsDosDevice('C:\\repo\\CONIN$.md')).toBe(false);
  });

  it('只是以 con / com 开头的正常名字不受影响', () => {
    expect(hasWindowsDosDevice('C:\\repo\\console.ts')).toBe(false);
    expect(hasWindowsDosDevice('C:\\repo\\context\\a.txt')).toBe(false);
    expect(hasWindowsDosDevice('C:\\repo\\conifer.md')).toBe(false);
    expect(hasWindowsDosDevice('C:\\repo\\commands\\COM10')).toBe(false);
    expect(hasWindowsDosDevice('/repo/notes.md')).toBe(false);
  });

  it('Windows 上护栏入口直接抛 -32012（判定发生在文件系统访问之前）', (ctx) => {
    if (process.platform !== 'win32') {
      ctx.skip();
      return;
    }
    try {
      canonicalizeTarget(path.join(os.tmpdir(), 'CON'));
      expect.unreachable('应当抛出异常');
    } catch (err) {
      expect((err as { code?: number }).code).toBe(-32012);
      expect((err as Error).message).toContain('保留设备名');
    }
  });

  it('POSIX 上同名路径照常放行（`con` 在那里只是普通目录名）', (ctx) => {
    if (process.platform === 'win32') {
      ctx.skip();
      return;
    }
    const target = path.join(os.tmpdir(), 'con', 'a.txt');
    expect(canonicalizeTarget(target)).toBe(target);
  });
});

/**
 * 多根护栏（真·多根工作区 S1）。
 *
 * 上面两个 describe 的用例**一行未改**仍须全绿：那才是「单根语义没被改坏」的证明，
 * 比新增几例更有说服力。本组只验「边界从 1 个变成 N 个」这件事本身。
 */
describe('assertPathInsideAny 多根护栏', () => {
  let base = '';
  let rootA = '';
  let rootB = '';
  let outside = '';

  beforeAll(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-multiroot-'));
    rootA = path.join(base, 'a');
    rootB = path.join(base, 'b');
    outside = path.join(base, 'outside');
    for (const dir of [rootA, rootB, outside]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(rootA, 'a.txt'), 'A', 'utf8');
    fs.writeFileSync(path.join(rootB, 'b.txt'), 'B', 'utf8');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'NO', 'utf8');
  });

  afterAll(() => {
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {
      /* 临时目录清理失败不该让用例变红 */
    }
  });

  it('第一个根命中：返回 canonical 路径与调用方声明的那个根', () => {
    const r = assertPathInsideAny([rootA, rootB], path.join(rootA, 'a.txt'));
    expect(r.resolved).toBe(fs.realpathSync(path.join(rootA, 'a.txt')));
    expect(r.root).toBe(rootA);
  });

  it('第二个根命中：边界是"任一"，不是只看第一个', () => {
    const r = assertPathInsideAny([rootA, rootB], path.join(rootB, 'b.txt'));
    expect(r.resolved).toBe(fs.realpathSync(path.join(rootB, 'b.txt')));
    expect(r.root).toBe(rootB);
  });

  it('全不命中：抛 PathError(-32012)，且文案列出全部根', () => {
    const target = path.join(outside, 'secret.txt');
    try {
      assertPathInsideAny([rootA, rootB], target);
      expect.unreachable('应当抛出异常');
    } catch (err) {
      expect((err as { code?: number }).code).toBe(-32012);
      const msg = (err as Error).message;
      expect(msg).toContain(rootA);
      expect(msg).toContain(rootB);
      expect(msg).toContain('共 2 个');
    }
  });

  it('相对路径落主根（roots[0]），不猜其它根里同名的那份', () => {
    // 两个根里出现同名文件，正是"猜最像的那个"最容易选错的场合
    fs.writeFileSync(path.join(rootB, 'a.txt'), 'B-A', 'utf8');
    const r = assertPathInsideAny([rootA, rootB], 'a.txt');
    expect(r.resolved).toBe(fs.realpathSync(path.join(rootA, 'a.txt')));
    expect(r.root).toBe(rootA);
  });

  it('根的写法不规范（带 `..` 折返）仍被认作同一个根', () => {
    // 字符串层面与 rootB 不同，只有先 canonical 化再比较才会命中
    const odd = `${rootB}${path.sep}..${path.sep}${path.basename(rootB)}`;
    expect(odd).not.toBe(rootB);
    const r = assertPathInsideAny([rootA, odd], path.join(rootB, 'b.txt'));
    expect(r.root).toBe(odd);
  });

  it('Windows 上根的大小写不影响命中（8.3 短名同理，都靠 canonical 比对）', (ctx) => {
    if (process.platform !== 'win32') {
      ctx.skip();
      return;
    }
    const r = assertPathInsideAny([rootB.toUpperCase()], path.join(rootB, 'b.txt'));
    expect(r.root).toBe(rootB.toUpperCase());
  });

  it('空列表：没有边界可比，宁可拒绝也不放行', () => {
    try {
      assertPathInsideAny([], path.join(rootA, 'a.txt'));
      expect.unreachable('应当抛出异常');
    } catch (err) {
      expect((err as { code?: number }).code).toBe(-32012);
      expect((err as Error).message).toContain('根列表为空');
    }
  });

  it('单根时越界文案与 assertPathInside 逐字一致（老用户看到的还是那句话）', () => {
    const target = path.join(outside, 'secret.txt');
    let single = '';
    let multi = '';
    try {
      assertPathInside(rootA, target);
    } catch (err) {
      single = (err as Error).message;
    }
    try {
      assertPathInsideAny([rootA], target);
    } catch (err) {
      multi = (err as Error).message;
    }
    expect(single).not.toBe('');
    expect(multi).toBe(single);
  });
});
