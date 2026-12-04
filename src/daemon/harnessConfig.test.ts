import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isProtectedPath,
  loadHarnessConfig,
  loadHarnessContextSection,
  MAX_CONTEXT_FILES,
  MAX_PROTECTED_PATHS,
  MAX_SESSION_TOKENS,
  MAX_TOOL_ROUNDS,
  MAX_VERIFY_COMMANDS,
} from './harnessConfig';

describe('harnessConfig（.codehelm/harness.json 加载、受保护路径与上下文注入）', () => {
  const temps: string[] = [];

  function mkWs(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-harness-cfg-'));
    temps.push(dir);
    return dir;
  }

  function writeHarnessJson(ws: string, raw: string): void {
    fs.mkdirSync(path.join(ws, '.codehelm'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.codehelm', 'harness.json'), raw, 'utf8');
  }

  afterEach(() => {
    while (temps.length) {
      const d = temps.pop();
      if (d) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  describe('loadHarnessConfig', () => {
    it('配置文件不存在时静默返回空配置且无告警', () => {
      const ws = mkWs();
      const res = loadHarnessConfig(ws);
      expect(res).toEqual({ config: {}, warnings: [] });
      expect(res.source).toBeUndefined();
    });

    it('正确解析完整合法配置且无告警', () => {
      const ws = mkWs();
      writeHarnessJson(
        ws,
        JSON.stringify({
          verify: { typecheck: 'npm run typecheck', test: 'npx vitest run' },
          protectedPaths: ['.env', 'secrets/**', '**/*.pem'],
          contextFiles: ['docs/arch.md', 'README.md'],
          maxToolRounds: 20,
          maxSessionTokens: 120_000,
          compactionMode: 'deterministic',
        }),
      );

      const res = loadHarnessConfig(ws);
      expect(res.source).toBe('.codehelm/harness.json');
      expect(res.warnings).toEqual([]);
      expect(res.config).toEqual({
        verify: { typecheck: 'npm run typecheck', test: 'npx vitest run' },
        protectedPaths: ['.env', 'secrets/**', '**/*.pem'],
        contextFiles: ['docs/arch.md', 'README.md'],
        maxToolRounds: 20,
        maxSessionTokens: 120_000,
        compactionMode: 'deterministic',
      });
    });

    it('JSON 损坏或顶层非对象时安全降级为空配置并产出 warning', () => {
      const ws1 = mkWs();
      writeHarnessJson(ws1, '{ "verify": { "test": "npm test" ');
      const res1 = loadHarnessConfig(ws1);
      expect(res1.config).toEqual({});
      expect(res1.source).toBe('.codehelm/harness.json');
      expect(res1.warnings.length).toBeGreaterThan(0);

      const ws2 = mkWs();
      writeHarnessJson(ws2, JSON.stringify(['not-an-object']));
      const res2 = loadHarnessConfig(ws2);
      expect(res2.config).toEqual({});
      expect(res2.warnings.length).toBeGreaterThan(0);
    });

    it('严格校验 verify：最多 12 条且忽略空值/非字符串', () => {
      const ws = mkWs();
      const verify: Record<string, unknown> = {
        emptyCmd: '   ',
        badType: 123,
      };
      for (let i = 1; i <= 15; i++) {
        verify[`cmd${i}`] = `echo ${i}`;
      }
      writeHarnessJson(ws, JSON.stringify({ verify }));

      const res = loadHarnessConfig(ws);
      expect(Object.keys(res.config.verify ?? {})).toHaveLength(MAX_VERIFY_COMMANDS);
      expect(res.config.verify?.emptyCmd).toBeUndefined();
      expect(res.config.verify?.badType).toBeUndefined();
      expect(res.warnings.some((w) => w.includes('最多支持 12'))).toBe(true);
    });

    it('严格校验 protectedPaths（最多 32 条）与 contextFiles（最多 10 条且拒绝 .. / 绝对路径）', () => {
      const ws = mkWs();
      const protectedPaths = Array.from({ length: 40 }, (_, i) => `dir${i}/**`);
      const contextFiles = [
        '../outside.md',
        'docs/../../secret.txt',
        '/etc/passwd',
        'C:\\Windows\\system.ini',
        'valid\0bad.txt',
        ...Array.from({ length: 12 }, (_, i) => `docs/f${i}.md`),
      ];
      writeHarnessJson(ws, JSON.stringify({ protectedPaths, contextFiles }));

      const res = loadHarnessConfig(ws);
      expect(res.config.protectedPaths).toHaveLength(MAX_PROTECTED_PATHS);
      expect(res.config.contextFiles).toHaveLength(MAX_CONTEXT_FILES);
      expect(res.config.contextFiles).toEqual(
        Array.from({ length: MAX_CONTEXT_FILES }, (_, i) => `docs/f${i}.md`),
      );
      expect(res.warnings.some((w) => w.includes('protectedPaths 最多支持'))).toBe(true);
      expect(res.warnings.some((w) => w.includes('contextFiles 最多支持'))).toBe(true);
      expect(res.warnings.some((w) => w.includes('..'))).toBe(true);
    });

    it('严格校验数值边界与 compactionMode 枚举', () => {
      const ws = mkWs();
      writeHarnessJson(
        ws,
        JSON.stringify({
          maxToolRounds: 999,
          maxSessionTokens: 9_999_999,
          compactionMode: 'invalid-mode',
        }),
      );
      const res = loadHarnessConfig(ws);
      expect(res.config.maxToolRounds).toBe(MAX_TOOL_ROUNDS);
      expect(res.config.maxSessionTokens).toBe(MAX_SESSION_TOKENS);
      expect(res.config.compactionMode).toBeUndefined();
      expect(res.warnings.length).toBeGreaterThanOrEqual(3);

      const ws2 = mkWs();
      writeHarnessJson(
        ws2,
        JSON.stringify({
          maxToolRounds: 0,
          maxSessionTokens: -10,
          compactionMode: 'off',
        }),
      );
      const res2 = loadHarnessConfig(ws2);
      expect(res2.config.maxToolRounds).toBe(1);
      expect(res2.config.maxSessionTokens).toBe(0);
      expect(res2.config.compactionMode).toBe('off');
      expect(res2.warnings.length).toBe(2);

      const ws3 = mkWs();
      writeHarnessJson(
        ws3,
        JSON.stringify({
          maxToolRounds: '10',
          maxSessionTokens: null,
        }),
      );
      const res3 = loadHarnessConfig(ws3);
      expect(res3.config.maxToolRounds).toBeUndefined();
      expect(res3.config.maxSessionTokens).toBeUndefined();
      expect(res3.warnings.length).toBe(2);
    });
  });

  describe('isProtectedPath', () => {
    it('支持 *、**、? 通配符', () => {
      expect(isProtectedPath('server.pem', ['*.pem'])).toBe(true);
      expect(isProtectedPath('certs/server.pem', ['*.pem'])).toBe(false);

      expect(isProtectedPath('server.pem', ['**/*.pem'])).toBe(true);
      expect(isProtectedPath('certs/prod/server.pem', ['**/*.pem'])).toBe(true);
      expect(isProtectedPath('a/b/c.ts', ['a/**/c.ts'])).toBe(true);
      expect(isProtectedPath('a/c.ts', ['a/**/c.ts'])).toBe(true);

      expect(isProtectedPath('key1.txt', ['key?.txt'])).toBe(true);
      expect(isProtectedPath('key12.txt', ['key?.txt'])).toBe(false);
      expect(isProtectedPath('key/.txt', ['key?.txt'])).toBe(false);
    });

    it('支持前缀目录匹配与精确文件匹配且不误伤兄弟路径', () => {
      expect(isProtectedPath('secrets/prod/token.json', ['secrets/'])).toBe(true);
      expect(isProtectedPath('secrets2/token.json', ['secrets/'])).toBe(false);

      expect(isProtectedPath('.github/workflows/ci.yml', ['.github/workflows'])).toBe(true);
      expect(isProtectedPath('.github/workflows', ['.github/workflows'])).toBe(true);
      expect(isProtectedPath('.github/workflows-dev/ci.yml', ['.github/workflows'])).toBe(false);

      expect(isProtectedPath('.env', ['.env'])).toBe(true);
      expect(isProtectedPath('.env.example', ['.env'])).toBe(false);
    });

    it('兼容反斜杠与前导 ./', () => {
      expect(isProtectedPath('./secrets\\db.key', ['secrets/**'])).toBe(true);
      expect(isProtectedPath('src/auth/index.ts', [])).toBe(false);
    });
  });

  describe('loadHarnessContextSection', () => {
    it('按顺序读取工作区内普通文件并忽略越界、目录与不存在文件', () => {
      const ws = mkWs();
      const outsideDir = mkWs();
      fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf8');
      fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
      fs.mkdirSync(path.join(ws, 'subdir'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'docs', 'a.md'), '内容 A', 'utf8');
      fs.writeFileSync(path.join(ws, 'docs', 'b.md'), '内容 B', 'utf8');

      const relOutside = path.relative(ws, path.join(outsideDir, 'secret.txt'));
      const section = loadHarnessContextSection(ws, [
        relOutside,
        path.join(outsideDir, 'secret.txt'),
        'subdir',
        'missing.md',
        'docs/a.md',
        'docs/b.md',
      ]);

      expect(section).toContain('### docs/a.md');
      expect(section).toContain('内容 A');
      expect(section).toContain('### docs/b.md');
      expect(section).toContain('内容 B');
      expect(section).not.toContain('TOP_SECRET');
    });

    it('超长时按 maxTotalChars 截断并显式标注', () => {
      const ws = mkWs();
      fs.writeFileSync(path.join(ws, 'long.md'), 'A'.repeat(1000), 'utf8');

      const section = loadHarnessContextSection(ws, ['long.md'], 200);
      expect(section).toContain('### long.md');
      expect(section).toContain('已按 200 字符上限截断');
      expect(section.length).toBeLessThan(350);
    });

    it('无可读文件时返回空字符串', () => {
      const ws = mkWs();
      expect(loadHarnessContextSection(ws, [])).toBe('');
      expect(loadHarnessContextSection(ws, ['not-exist.md'])).toBe('');
    });
  });
});
