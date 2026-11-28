/**
 * DaemonManager 的两道前置门禁（P0-1 工作区信任、P0-2 无文件夹）验证。
 *
 * 要钉住的核心不变式：**拦下来的时候，一个配置项都还没被读**。
 * 这两道门之所以是 P0：`start()` 是唯一会 spawn 子进程的入口（`restart()` 也走它），
 * 而"要执行的命令"来自配置项 `codehelm.daemon.command` —— 门开在配置之前，恶意/异常的工作区
 * 才无从注入；门开在配置之后，就只是个提示而已。
 *
 * 环境说明：本仓库没有 vitest alias 配置，扩展侧模块（import vscode）在这里统一靠
 * `vi.mock('vscode')` 顶掉宿主 API；daemon 侧模块刻意不 import vscode，所以单测能直跑。
 * 用 `vi.hoisted` 而不是普通顶层 const：`vi.mock` 会被提升到 import 之前，
 * 普通 const 在工厂执行时还处于 TDZ。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const h = vi.hoisted(() => {
  /** getConfiguration 假体：记录被读过的键，便于断言"门禁在读配置之前" */
  const readKeys: string[] = [];
  const configGet = vi.fn((key: string, def: unknown) => {
    readKeys.push(key);
    return def;
  });
  /** 工作区形状可切换：undefined = 没打开文件夹（P0-2 场景） */
  const state: { folders: Array<{ uri: { fsPath: string } }> | undefined } = {
    folders: [{ uri: { fsPath: '/repo' } }],
  };
  return { readKeys, configGet, state };
});

vi.mock('vscode', () => ({
  workspace: {
    isTrusted: true,
    get workspaceFolders() {
      return h.state.folders;
    },
    getConfiguration: () => ({ get: h.configGet }),
    onDidGrantWorkspaceTrust: () => ({ dispose() {} }),
  },
  window: { createOutputChannel: () => ({ appendLine() {}, dispose() {} }) },
  commands: { executeCommand: async () => undefined },
}));

import {
  DaemonManager,
  buildDaemonArgs,
  isDshDaemonCommandLine,
  readProcessCommandLine,
  splitCommandLine,
} from './daemonManager';

const ONE_FOLDER = [{ uri: { fsPath: '/repo' } }];

/** 每次 start 前清空读数，便于逐次断言"配置有没有被读到"。 */
async function startWith(m: DaemonManager) {
  h.readKeys.length = 0;
  h.configGet.mockClear();
  await m.start();
  return h.readKeys.slice();
}

function makeManager(isTrusted?: () => boolean) {
  return new DaemonManager({ extensionPath: '/ext', isTrusted });
}

beforeEach(() => {
  h.state.folders = ONE_FOLDER;
});

describe('DaemonManager：工作区信任门禁（P0-1）', () => {
  it('未受信任：start() 立刻进入 restricted，且一个配置项都没读', async () => {
    const m = makeManager(() => false);
    const read = await startWith(m);

    expect(m.getStatus().status).toBe('restricted');
    expect(m.getStatus().detail).toContain('信任此工作区');
    // 关键不变式：连 codehelm.daemon.command 都没被读到，恶意工作区无从注入要执行的进程
    expect(read).toEqual([]);
  });

  it('未受信任：restart() 同样被拦住（不能靠重启绕过）', async () => {
    const m = makeManager(() => false);
    await m.restart();
    expect(m.getStatus().status).toBe('restricted');
  });

  it('已受信任：越过门禁进入启动流程（开始读配置）', async () => {
    const m = makeManager(() => true);
    const read = await startWith(m);

    expect(m.getStatus().status).not.toBe('restricted');
    expect(read).toContain('daemon.mode');
  });

  it('信任状态在两次 start 之间变化：第二次能正常启动', async () => {
    let trusted = false;
    const m = makeManager(() => trusted);

    await startWith(m);
    expect(m.getStatus().status).toBe('restricted');

    trusted = true; // 模拟用户点了「信任此工作区」
    const read = await startWith(m);
    expect(m.getStatus().status).not.toBe('restricted');
    expect(read).toContain('daemon.mode');
  });

  it('缺省（未注入 isTrusted）：视为已信任，保持裸用/测试可用', async () => {
    const m = makeManager();
    const read = await startWith(m);

    expect(m.getStatus().status).not.toBe('restricted');
    expect(read).toContain('daemon.mode');
  });
});

describe('DaemonManager：无工作区门禁（P0-2）', () => {
  it('已受信任但没打开文件夹：disabled + 明确指引，且不猜根、不读配置', async () => {
    h.state.folders = undefined;
    const m = makeManager(() => true);
    const read = await startWith(m);

    expect(m.getStatus().status).toBe('disabled');
    expect(m.getStatus().detail).toContain('打开文件夹');
    // 旧实现会回落 process.cwd() 并照常去读配置、拉起 daemon —— 那就是"工作区跑偏"的来源
    expect(read).toEqual([]);
  });

  it('空文件夹数组（打开了空窗口）与 undefined 同等对待', async () => {
    h.state.folders = [];
    const m = makeManager(() => true);
    await startWith(m);
    expect(m.getStatus().status).toBe('disabled');
  });

  it('未受信任 + 没打开文件夹：信任门优先（安全 > 可用性）', async () => {
    h.state.folders = undefined;
    const m = makeManager(() => false);
    await startWith(m);
    expect(m.getStatus().status).toBe('restricted');
  });

  it('先无文件夹被拦，后打开文件夹即可正常启动', async () => {
    h.state.folders = undefined;
    const m = makeManager(() => true);
    await startWith(m);
    expect(m.getStatus().status).toBe('disabled');

    h.state.folders = ONE_FOLDER; // 模拟用户「打开文件夹」
    const read = await startWith(m);
    expect(m.getStatus().status).not.toBe('disabled');
    expect(read).toContain('daemon.mode');
  });
});

describe('splitCommandLine：解析用户配置的外部 daemon 启动命令', () => {
  it('按空白切分，引号内的空格被保留', () => {
    expect(splitCommandLine('node /a/b.js --port 0')).toEqual(['node', '/a/b.js', '--port', '0']);
    expect(splitCommandLine('"C:\\Program Files\\node.exe" /a/b.js')).toEqual([
      'C:\\Program Files\\node.exe',
      '/a/b.js',
    ]);
  });

  it('反斜杠**不是**转义符（Windows 路径原样保留）', () => {
    // 回归：若把 `\` 当转义符，`"C:\Program Files\app.exe"` 会被吃成 `C:Program Filesapp.exe`
    expect(splitCommandLine('"C:\\Program Files\\app.exe"')).toEqual([
      'C:\\Program Files\\app.exe',
    ]);
    // 未加引号时反斜杠照样不参与解析，只按空白切
    expect(splitCommandLine('C:\\Program Files\\app.exe')).toEqual([
      'C:\\Program',
      'Files\\app.exe',
    ]);
  });

  it('单引号同样成对；空参数 `""` 不被丢掉', () => {
    expect(splitCommandLine("node 'a b.js'")).toEqual(['node', 'a b.js']);
    expect(splitCommandLine('node ""')).toEqual(['node', '']);
  });

  it('未闭合引号宽松处理（延续到结尾），不抛错', () => {
    expect(splitCommandLine('node "a b.js')).toEqual(['node', 'a b.js']);
  });

  it('多余空白 / 制表符 / 换行不产生空参数', () => {
    expect(splitCommandLine('  node   \t a.js \n')).toEqual(['node', 'a.js']);
    expect(splitCommandLine('   ')).toEqual([]);
  });
});

describe('isDshDaemonCommandLine：回收陈旧 daemon 前的身份核对', () => {
  // 用真实的 VSIX 安装布局：安装根下按版本分目录，升级后旧目录还留在那里
  const EXT_ROOT = '/home/u/.vscode/extensions';
  const EXT = `${EXT_ROOT}/pub.codehelm-0.9.0`;
  const ROOT = '/home/u/proj';

  it('认出本扩展当前目录拉起的 daemon', () => {
    expect(
      isDshDaemonCommandLine(
        `node ${EXT}/out/daemon/index.js --port 0 --workspace ${ROOT}`,
        EXT,
        ROOT,
      ),
    ).toBe(true);
  });

  it('升级后仍跑在旧版本目录里的那个也认（同安装根、目录名不同）', () => {
    // 陈旧 daemon 的意义就在这里：它跑在上一版目录里，只比完整路径会漏掉它
    expect(
      isDshDaemonCommandLine(
        `node ${EXT_ROOT}/pub.codehelm-0.8.0/out/daemon/index.js --port 0 --workspace ${ROOT}`,
        EXT,
        ROOT,
      ),
    ).toBe(true);
  });

  it('Windows 反斜杠路径同样识别（大小写与分隔符统一归一化）', () => {
    expect(
      isDshDaemonCommandLine(
        'node.exe C:\\Users\\u\\.vscode\\extensions\\pub.codehelm-0.9.0\\out\\daemon\\index.js ' +
          '--port 0 --workspace C:\\Users\\u\\Proj',
        'C:\\Users\\u\\.vscode\\extensions\\pub.codehelm-0.9.0',
        'c:\\users\\u\\proj',
      ),
    ).toBe(true);
  });

  it('同机别的 Node 应用入口脚本恰好也叫 daemon/index.js：不认（旧实现的误杀口子）', () => {
    // 这条进程能骗过旧的 `norm.includes('daemon/index.js')`，而它的 pid 完全可能
    // 正好落在被复用或被改写的端口文件里 —— 那就是一次误杀
    expect(
      isDshDaemonCommandLine(
        'node /opt/other-app/daemon/index.js --workspace /home/u/proj',
        EXT,
        ROOT,
      ),
    ).toBe(false);
  });

  it('安装根之外的 out/daemon/index.js：不认', () => {
    expect(
      isDshDaemonCommandLine(
        'node /home/u/other/out/daemon/index.js --workspace /home/u/proj',
        EXT,
        ROOT,
      ),
    ).toBe(false);
  });

  it('同一个扩展拉起、但服务的是另一个工作区：不认（挡住跨工作区误杀）', () => {
    // 两关里的第二关就是为它存在的：命令行前半段与"本扩展的 daemon"一字不差
    expect(
      isDshDaemonCommandLine(
        `node ${EXT}/out/daemon/index.js --port 0 --workspace /home/u/other-proj`,
        EXT,
        ROOT,
      ),
    ).toBe(false);
  });

  it('命令行里没有 --workspace：身份不明，不认', () => {
    expect(isDshDaemonCommandLine(`node ${EXT}/out/daemon/index.js --port 0`, EXT, ROOT)).toBe(
      false,
    );
  });

  it('工作区根为空 / 命令行读不到：不认（失败关闭）', () => {
    expect(
      isDshDaemonCommandLine(`node ${EXT}/out/daemon/index.js --workspace ${ROOT}`, EXT, ''),
    ).toBe(false);
    expect(isDshDaemonCommandLine('', EXT, ROOT)).toBe(false);
    expect(isDshDaemonCommandLine(undefined, EXT, ROOT)).toBe(false);
  });
});

describe('recycleStaleDaemon：杀进程前先验身份（失败关闭）', () => {
  /** 直接驱动 private 方法：要验的是"kill 与否"的决策本身，不该为此真去 spawn 一个 daemon */
  interface RecycleHost {
    workspaceRoot: string;
    recycleStaleDaemon(connectedPid?: number): Promise<void>;
  }

  // 生产实现里的探针是异步的（要 spawn 子进程）；用例只关心"读到什么命令行"，
  // 所以这里统一把同步假值包成 Promise，免得每个用例都写 async。
  function makeRecycler(probe: (pid: number) => string | undefined, dir: string): RecycleHost {
    const m = new DaemonManager({
      extensionPath: '/ext',
      isTrusted: () => true,
      readProcessCommandLine: async (pid) => probe(pid),
    });
    (m as unknown as RecycleHost).workspaceRoot = dir;
    return m as unknown as RecycleHost;
  }

  function writePortFile(dir: string, pid: number): string {
    const dsh = path.join(dir, '.codehelm');
    fs.mkdirSync(dsh, { recursive: true });
    const file = path.join(dsh, 'daemon.json');
    fs.writeFileSync(file, JSON.stringify({ port: 12345, pid }), 'utf8');
    return file;
  }

  function withTmpDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-recycle-'));
    return fn(dir).finally(() => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    });
  }

  it('pid 指向无关进程：只移除端口文件，绝不动手 kill', async () => {
    await withTmpDir(async (dir) => {
      const portFile = writePortFile(dir, 4242);
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      try {
        await makeRecycler(() => 'C:\\Windows\\explorer.exe', dir).recycleStaleDaemon();
        expect(kill).not.toHaveBeenCalled();
        // 不杀的代价很小：端口文件照样清掉，新 daemon 会在新端口拉起
        expect(fs.existsSync(portFile)).toBe(false);
      } finally {
        kill.mockRestore();
      }
    });
  });

  it('探针读到的是另一个工作区的 daemon：不杀（端口文件照样清掉）', async () => {
    await withTmpDir(async (dir) => {
      const portFile = writePortFile(dir, 4251);
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      try {
        // 入口脚本确实是本扩展的，但 --workspace 指向别处：端口文件被改写或被 pid 复用
        await makeRecycler(
          () => 'node /ext/out/daemon/index.js --port 0 --workspace /elsewhere/proj',
          dir,
        ).recycleStaleDaemon();
        expect(kill).not.toHaveBeenCalled();
        // 不杀的代价只是那个进程继续活着；端口文件仍要清，否则新 daemon 起不来
        expect(fs.existsSync(portFile)).toBe(false);
      } finally {
        kill.mockRestore();
      }
    });
  });

  it('探针读不到命令行（抛错 / 权限不足）：同样不 kill（宁可不杀，不误杀）', async () => {
    await withTmpDir(async (dir) => {
      writePortFile(dir, 4243);
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      try {
        await makeRecycler(() => {
          throw new Error('EACCES');
        }, dir).recycleStaleDaemon();
        expect(kill).not.toHaveBeenCalled();
      } finally {
        kill.mockRestore();
      }
    });
  });

  it('确认为 CodeHelm daemon 进程：才真的结束它', async () => {
    await withTmpDir(async (dir) => {
      writePortFile(dir, 4244);
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      try {
        // 命令行要带上 --workspace：身份判定除入口脚本外还要求它指向同一个工作区
        await makeRecycler(
          () => `node /ext/out/daemon/index.js --port 0 --workspace ${dir}`,
          dir,
        ).recycleStaleDaemon();
        expect(kill).toHaveBeenCalledWith(4244);
      } finally {
        kill.mockRestore();
      }
    });
  });

  it('daemon 自报 pid 与端口文件一致：直接结束，且完全不调用命令行探针', async () => {
    await withTmpDir(async (dir) => {
      writePortFile(dir, 4245);
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      const probe = vi.fn(() => 'node /ext/out/daemon/index.js');
      try {
        await makeRecycler(probe, dir).recycleStaleDaemon(4245);
        expect(kill).toHaveBeenCalledWith(4245);
        // 这条路径存在的意义就是"不 spawn 查询进程"：Windows 上那一步冷启动要 0.5~1.5s，
        // 企业环境里还可能被 AppLocker 拦掉。探针一旦被调用，这个收益就没了。
        expect(probe).not.toHaveBeenCalled();
      } finally {
        kill.mockRestore();
      }
    });
  });

  it('自报 pid 与端口文件不一致：不杀（文件可能被改写），也不读命令行', async () => {
    await withTmpDir(async (dir) => {
      writePortFile(dir, 4246);
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      const probe = vi.fn(() => 'node /ext/out/daemon/index.js');
      try {
        await makeRecycler(probe, dir).recycleStaleDaemon(9999);
        expect(kill).not.toHaveBeenCalled();
        // 自报 pid 已经给出了否证，没必要再去 spawn 一个进程确认
        expect(probe).not.toHaveBeenCalled();
      } finally {
        kill.mockRestore();
      }
    });
  });

  it('端口文件缺失或损坏：不抛错、不 kill', async () => {
    await withTmpDir(async (dir) => {
      const dsh = path.join(dir, '.codehelm');
      fs.mkdirSync(dsh, { recursive: true });
      fs.writeFileSync(path.join(dsh, 'daemon.json'), 'not json', 'utf8');
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      try {
        await makeRecycler(() => 'node /ext/out/daemon/index.js', dir).recycleStaleDaemon();
        expect(kill).not.toHaveBeenCalled();
      } finally {
        kill.mockRestore();
      }
    });
  });

  it('readProcessCommandLine 的契约：拿不到就返回 undefined，绝不抛错', async () => {
    const pid = 0x7fffffff; // 必然不存在
    // 一次调用即覆盖两条契约：抛错会让本用例直接失败（等价于旧版的 not.toThrow()），
    // 不抛错才拿得到返回值。
    // 只调一次是因为 Windows 分支仍要 spawn PowerShell（本机实测 0.8s 级、硬上限 3000ms）——
    // 改成异步后它不再阻塞事件循环，但仍占用本用例的等待时间。
    const cmd = await readProcessCommandLine(pid);
    expect(cmd).toBeUndefined();
  });
});

/**
 * S3：扩展侧必须把**每个**工作区文件夹都作为 `--workspace` 传给 daemon。
 *
 * 漏传的后果不是"少一个功能"，而是那个文件夹里的读写全部报 `-32012`，而报错文案说的是
 * "路径越界" —— 用户会往权限/信任设置的方向查，真实原因只是参数少传了一个。
 */
describe('buildDaemonArgs：多根时每个文件夹都要进 argv', () => {
  it('N 个根 → N 组 `--workspace <dir>`，顺序与 roots 一致（第一个即主根）', () => {
    const args = buildDaemonArgs('/ext/out/daemon/index.js', '/a/.codehelm/daemon.json', [
      '/a',
      '/b',
      '/c',
    ]);
    expect(args).toEqual([
      '/ext/out/daemon/index.js',
      '--port',
      '0',
      '--port-file',
      '/a/.codehelm/daemon.json',
      '--workspace',
      '/a',
      '--workspace',
      '/b',
      '--workspace',
      '/c',
    ]);
  });

  it('单根时与旧参数形态逐字一致（多根改造不得改变单根行为）', () => {
    expect(buildDaemonArgs('/ext/out/daemon/index.js', '/a/.codehelm/daemon.json', ['/a'])).toEqual(
      [
        '/ext/out/daemon/index.js',
        '--port',
        '0',
        '--port-file',
        '/a/.codehelm/daemon.json',
        '--workspace',
        '/a',
      ],
    );
  });
});
