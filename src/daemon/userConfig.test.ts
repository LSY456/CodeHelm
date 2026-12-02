import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  defaultUserCodeHelmDir,
  defaultUserConfigPath,
  defaultWorkspacesPath,
  loadRecentWorkspaces,
  loadUserConfig,
  MAX_RECENT_WORKSPACES,
  recordRecentWorkspace,
  saveUserConfig,
  toPublicConfig,
  UserWebConfig,
} from './userConfig';

let root = '';
let caseSeq = 0;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-user-config-'));
});

afterAll(() => {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function nextDir(subName?: string): string {
  caseSeq++;
  const base = path.join(root, `case-${caseSeq}`);
  return subName ? path.join(base, subName) : base;
}

describe('默认路径解析', () => {
  it('解析到当前用户主目录下的 .codehelm 及其配置文件', () => {
    const homeDir = path.join(os.homedir(), '.codehelm');
    expect(defaultUserCodeHelmDir()).toBe(homeDir);
    expect(defaultUserConfigPath()).toBe(path.join(homeDir, 'config.json'));
    expect(defaultWorkspacesPath()).toBe(path.join(homeDir, 'workspaces.json'));
  });
});

describe('loadUserConfig 与字段校验', () => {
  it('文件不存在时安全返回空对象', () => {
    const file = path.join(nextDir(), 'missing.json');
    expect(loadUserConfig(file)).toEqual({});
  });

  it('JSON 损坏或非对象结构时安全回落为 {} 且不抛错', () => {
    const dir = nextDir();
    fs.mkdirSync(dir, { recursive: true });

    const broken = path.join(dir, 'broken.json');
    fs.writeFileSync(broken, '{ not valid json', 'utf8');
    expect(loadUserConfig(broken)).toEqual({});

    const arrFile = path.join(dir, 'array.json');
    fs.writeFileSync(arrFile, '[1, 2, 3]', 'utf8');
    expect(loadUserConfig(arrFile)).toEqual({});

    const nullFile = path.join(dir, 'null.json');
    fs.writeFileSync(nullFile, 'null', 'utf8');
    expect(loadUserConfig(nullFile)).toEqual({});
  });

  it('对 maxToolRounds / temperature / provider / theme 做区间与枚举校验', () => {
    const dir = nextDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'config.json');

    fs.writeFileSync(
      file,
      JSON.stringify({
        apiKey: '  sk-valid-key  ',
        model: 'deepseek-chat',
        baseURL: 'https://api.deepseek.com/v1',
        provider: 'invalid-provider',
        preset: 'default',
        maxToolRounds: 99,
        maxContextTokens: -100,
        temperature: 2.5,
        theme: 'neon',
      }),
      'utf8',
    );

    expect(loadUserConfig(file)).toEqual({
      apiKey: 'sk-valid-key',
      model: 'deepseek-chat',
      baseURL: 'https://api.deepseek.com/v1',
      preset: 'default',
    });

    // 边界值校验：允许下限与上限
    fs.writeFileSync(
      file,
      JSON.stringify({
        provider: 'anthropic',
        theme: 'dark',
        maxToolRounds: 1,
        temperature: 0,
        maxContextTokens: 49152,
      }),
      'utf8',
    );
    expect(loadUserConfig(file)).toEqual({
      provider: 'anthropic',
      theme: 'dark',
      maxToolRounds: 1,
      temperature: 0,
      maxContextTokens: 49152,
    });

    fs.writeFileSync(
      file,
      JSON.stringify({
        provider: 'openai',
        theme: 'system',
        maxToolRounds: 50,
        temperature: 2,
      }),
      'utf8',
    );
    expect(loadUserConfig(file)).toEqual({
      provider: 'openai',
      theme: 'system',
      maxToolRounds: 50,
      temperature: 2,
    });

    // 下界之外被剔除
    fs.writeFileSync(
      file,
      JSON.stringify({
        maxToolRounds: 0,
        temperature: -0.01,
      }),
      'utf8',
    );
    expect(loadUserConfig(file)).toEqual({});
  });
});

describe('saveUserConfig：新建、合并与 apiKey 保护', () => {
  it('新建配置并原子落盘，不残留 .tmp 文件；.codehelm 目录附带 .gitignore', () => {
    const dir = nextDir('.codehelm');
    const file = path.join(dir, 'config.json');

    const saved = saveUserConfig(
      {
        apiKey: 'sk-secret-001',
        model: 'deepseek-flash',
        baseURL: 'https://api.deepseek.com/v1',
        provider: 'auto',
        maxToolRounds: 12,
        maxContextTokens: 64000,
        temperature: 0.3,
        theme: 'dark',
      },
      file,
    );

    expect(saved).toEqual({
      apiKey: 'sk-secret-001',
      model: 'deepseek-flash',
      baseURL: 'https://api.deepseek.com/v1',
      provider: 'auto',
      maxToolRounds: 12,
      maxContextTokens: 64000,
      temperature: 0.3,
      theme: 'dark',
    });

    expect(loadUserConfig(file)).toEqual(saved);
    expect(fs.existsSync(path.join(dir, '.gitignore'))).toBe(true);
    const leftoverTmp = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
    expect(leftoverTmp).toEqual([]);
  });

  it('合并更新字段时，undefined / 空串 / 纯空白 apiKey 均不覆盖已有 apiKey', () => {
    const file = path.join(nextDir(), 'config.json');
    saveUserConfig(
      {
        apiKey: 'sk-keep-me',
        model: 'deepseek-flash',
        maxToolRounds: 8,
      },
      file,
    );

    // 1. patch 不传 apiKey
    const afterUndefined = saveUserConfig(
      { model: 'claude-3-7-sonnet', provider: 'anthropic' },
      file,
    );
    expect(afterUndefined.apiKey).toBe('sk-keep-me');
    expect(afterUndefined.model).toBe('claude-3-7-sonnet');
    expect(afterUndefined.provider).toBe('anthropic');
    expect(afterUndefined.maxToolRounds).toBe(8);

    // 2. patch 传空串 apiKey: ''
    const afterEmpty = saveUserConfig({ apiKey: '', temperature: 0.7 }, file);
    expect(afterEmpty.apiKey).toBe('sk-keep-me');
    expect(afterEmpty.temperature).toBe(0.7);

    // 3. patch 传纯空白 apiKey: '   '
    const afterBlank = saveUserConfig({ apiKey: '   ', theme: 'light' }, file);
    expect(afterBlank.apiKey).toBe('sk-keep-me');
    expect(afterBlank.theme).toBe('light');

    // 4. 传入新非空 apiKey 时正常更新
    const afterReplace = saveUserConfig({ apiKey: '  sk-new-key  ' }, file);
    expect(afterReplace.apiKey).toBe('sk-new-key');
    expect(loadUserConfig(file).apiKey).toBe('sk-new-key');
  });

  it('显式 clearApiKey: true 时删除 apiKey，且不把 clearApiKey 写入磁盘', () => {
    const file = path.join(nextDir(), 'config.json');
    saveUserConfig({ apiKey: 'sk-to-delete', model: 'deepseek-flash' }, file);

    const cleared = saveUserConfig({ clearApiKey: true, theme: 'system' }, file);
    expect(cleared.apiKey).toBeUndefined();
    expect('apiKey' in cleared).toBe(false);
    expect(cleared.model).toBe('deepseek-flash');
    expect(cleared.theme).toBe('system');

    const rawOnDisk = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect('apiKey' in rawOnDisk).toBe(false);
    expect('clearApiKey' in rawOnDisk).toBe(false);
    expect(loadUserConfig(file).apiKey).toBeUndefined();
  });

  it('patch 中越界数值与非法枚举不会破坏已有合法值', () => {
    const file = path.join(nextDir(), 'config.json');
    saveUserConfig({ maxToolRounds: 10, temperature: 0.5, provider: 'openai' }, file);

    const updated = saveUserConfig(
      {
        maxToolRounds: 100,
        temperature: -1,
        provider: 'bogus' as UserWebConfig['provider'],
      },
      file,
    );
    expect(updated).toEqual({ maxToolRounds: 10, temperature: 0.5, provider: 'openai' });
  });
});

describe('toPublicConfig：脱敏视图', () => {
  it('绝不包含 apiKey 明文，仅暴露 hasApiKey 布尔值', () => {
    const secret = 'sk-super-secret-value-9999';
    const pub = toPublicConfig({
      apiKey: secret,
      model: 'deepseek-flash',
      provider: 'auto',
      maxToolRounds: 8,
      theme: 'dark',
    });

    expect(pub).toEqual({
      model: 'deepseek-flash',
      provider: 'auto',
      maxToolRounds: 8,
      theme: 'dark',
      hasApiKey: true,
    });
    expect('apiKey' in pub).toBe(false);
    expect(JSON.stringify(pub)).not.toContain(secret);
  });

  it('apiKey 缺失或纯空白时 hasApiKey 为 false', () => {
    expect(toPublicConfig({}).hasApiKey).toBe(false);
    expect(toPublicConfig({ apiKey: '' }).hasApiKey).toBe(false);
    expect(toPublicConfig({ apiKey: '   \t ' }).hasApiKey).toBe(false);
  });
});

describe('最近工作区：loadRecentWorkspaces 与 recordRecentWorkspace', () => {
  it('文件不存在或 JSON 损坏时安全返回空数组', () => {
    const dir = nextDir();
    fs.mkdirSync(dir, { recursive: true });
    expect(loadRecentWorkspaces(path.join(dir, 'missing.json'))).toEqual([]);

    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{ broken', 'utf8');
    expect(loadRecentWorkspaces(bad)).toEqual([]);
  });

  it('记录工作区按 lastUsedAt 倒序排列，并支持去重（Windows 下大小写不敏感）', () => {
    const dir = nextDir();
    const file = path.join(dir, 'workspaces.json');
    const wsA = path.join(dir, 'AlphaProject');
    const wsB = path.join(dir, 'BetaProject');

    recordRecentWorkspace(wsA, file, () => 1000);
    recordRecentWorkspace(wsB, file, () => 2000);

    // 再次访问 wsA（Windows 下改大小写也应命中去重并置顶）
    const wsARevisit = process.platform === 'win32' ? path.join(dir, 'alphaproject') : wsA;
    const list = recordRecentWorkspace(wsARevisit, file, () => 3000);

    expect(list).toHaveLength(2);
    expect(list[0].lastUsedAt).toBe(3000);
    expect(list[0].path.toLowerCase()).toBe(path.resolve(wsA).toLowerCase());
    expect(list[1].lastUsedAt).toBe(2000);
    expect(list[1].path).toBe(path.resolve(wsB));
    expect(list[1].name).toBe('BetaProject');

    // 重新从磁盘加载一致，且无临时文件残留
    expect(loadRecentWorkspaces(file)).toEqual(list);
    expect(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('超出 12 条时截断保留最近使用的 12 条', () => {
    const dir = nextDir();
    const file = path.join(dir, 'workspaces.json');

    let ts = 100;
    let latest = [] as ReturnType<typeof recordRecentWorkspace>;
    for (let i = 1; i <= 16; i++) {
      ts += 10;
      latest = recordRecentWorkspace(path.join(dir, `repo-${i}`), file, () => ts);
    }

    expect(latest).toHaveLength(MAX_RECENT_WORKSPACES);
    expect(latest).toHaveLength(12);
    expect(latest[0].name).toBe('repo-16');
    expect(latest[11].name).toBe('repo-5');
    // 最旧的 repo-1 .. repo-4 已被淘汰
    expect(latest.some((w) => w.name === 'repo-1')).toBe(false);
    expect(latest.some((w) => w.name === 'repo-4')).toBe(false);
    expect(loadRecentWorkspaces(file)).toEqual(latest);
  });

  it('空白路径不写入，保持原列表不变', () => {
    const dir = nextDir();
    const file = path.join(dir, 'workspaces.json');
    recordRecentWorkspace(path.join(dir, 'proj'), file, () => 500);
    const afterBlank = recordRecentWorkspace('   ', file, () => 600);
    expect(afterBlank).toHaveLength(1);
    expect(afterBlank[0].name).toBe('proj');
  });
});
