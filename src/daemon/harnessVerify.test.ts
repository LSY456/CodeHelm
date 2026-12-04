import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectVerifyCommands, formatVerifyDigest } from './harnessVerify';
import type { VerifyCheckResult } from './harnessVerify';

describe('harnessVerify（多生态验证命令探测与高信噪比摘要）', () => {
  const temps: string[] = [];

  function mkWs(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-harness-verify-'));
    temps.push(dir);
    return dir;
  }

  afterEach(() => {
    while (temps.length) {
      const d = temps.pop();
      if (d) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  describe('detectVerifyCommands', () => {
    it('优先使用 harnessConfig.verify，不回退自动探测', () => {
      const ws = mkWs();
      fs.writeFileSync(
        path.join(ws, 'package.json'),
        JSON.stringify({ scripts: { test: 'vitest', lint: 'eslint .' } }),
        'utf8',
      );
      fs.writeFileSync(path.join(ws, 'Cargo.toml'), '[package]\nname="demo"\n', 'utf8');

      const cmds = detectVerifyCommands(ws, {
        verify: { custom: 'npm run check:all', smoke: 'node smoke.js' },
      });
      expect(cmds).toEqual([
        { name: 'custom', command: 'npm run check:all', source: 'harness' },
        { name: 'smoke', command: 'node smoke.js', source: 'harness' },
      ]);
    });

    it('自动探测 package.json 中的 typecheck / lint / test（按固定顺序）', () => {
      const ws = mkWs();
      fs.writeFileSync(
        path.join(ws, 'package.json'),
        JSON.stringify({
          scripts: {
            test: 'vitest run',
            dev: 'vite',
            typecheck: 'tsc --noEmit',
            lint: '   ',
          },
        }),
        'utf8',
      );

      const cmds = detectVerifyCommands(ws);
      expect(cmds).toEqual([
        { name: 'typecheck', command: 'npm run typecheck', source: 'package.json' },
        { name: 'test', command: 'npm run test', source: 'package.json' },
      ]);
    });

    it('自动探测 Rust / Go / Python 多生态项目', () => {
      const ws = mkWs();
      fs.writeFileSync(path.join(ws, 'Cargo.toml'), '[package]\nname="app"\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'go.mod'), 'module example.com/app\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'pyproject.toml'), '[project]\nname="app"\n', 'utf8');

      const cmds = detectVerifyCommands(ws);
      expect(cmds).toEqual([
        { name: 'cargo-check', command: 'cargo check', source: 'cargo' },
        { name: 'cargo-test', command: 'cargo test', source: 'cargo' },
        { name: 'go-test', command: 'go test ./...', source: 'go' },
        { name: 'pytest', command: 'pytest -q', source: 'python' },
      ]);
    });

    it('package.json 损坏时安全跳过且不影响其他生态探测', () => {
      const ws = mkWs();
      fs.writeFileSync(path.join(ws, 'package.json'), '{ broken json', 'utf8');
      fs.writeFileSync(path.join(ws, 'go.mod'), 'module example.com/app\n', 'utf8');

      const cmds = detectVerifyCommands(ws);
      expect(cmds).toEqual([{ name: 'go-test', command: 'go test ./...', source: 'go' }]);
    });

    it('空工作区返回空列表', () => {
      const ws = mkWs();
      expect(detectVerifyCommands(ws)).toEqual([]);
    });
  });

  describe('formatVerifyDigest', () => {
    it('空结果列表返回清晰摘要', () => {
      expect(formatVerifyDigest([])).toContain('0/0');
    });

    it('全部通过时输出紧凑摘要且不展开通过项冗长日志', () => {
      const results: VerifyCheckResult[] = [
        {
          name: 'typecheck',
          command: 'npm run typecheck',
          ok: true,
          exitCode: 0,
          durationMs: 412,
          output: 'HUGE_SUCCESS_LOG_SHOULD_NOT_APPEAR',
        },
        {
          name: 'test',
          command: 'npm run test',
          ok: true,
          exitCode: 0,
          durationMs: 1250,
          output: 'all 42 tests passed',
        },
      ];

      const digest = formatVerifyDigest(results);
      expect(digest).toContain('2/2 通过');
      expect(digest).toContain('[PASS] typecheck');
      expect(digest).toContain('exit=0');
      expect(digest).toContain('412ms');
      expect(digest).toContain('[PASS] test');
      expect(digest).not.toContain('HUGE_SUCCESS_LOG_SHOULD_NOT_APPEAR');
    });

    it('失败项默认仅保留最后 35 行并标注省略行数，支持自定义 maxTailLines', () => {
      const longOutput = Array.from({ length: 60 }, (_, i) => `line-${i + 1}`).join('\n');
      const results: VerifyCheckResult[] = [
        {
          name: 'lint',
          command: 'npm run lint',
          ok: true,
          exitCode: 0,
          durationMs: 120,
          output: 'ok',
        },
        {
          name: 'test',
          command: 'npm run test',
          ok: false,
          exitCode: 1,
          durationMs: 890,
          output: longOutput,
          truncated: true,
        },
      ];

      const defaultDigest = formatVerifyDigest(results);
      expect(defaultDigest).toContain('1/2 通过，1 项失败');
      expect(defaultDigest).toContain('[FAIL] test');
      expect(defaultDigest).toContain('exit=1');
      expect(defaultDigest).toContain('890ms');
      expect(defaultDigest).toContain('output=truncated');
      expect(defaultDigest).toContain('已省略前 25 行，仅展示最后 35 行');
      expect(defaultDigest).not.toContain('| line-25\n');
      expect(defaultDigest).toContain('| line-26');
      expect(defaultDigest).toContain('| line-60');

      const customDigest = formatVerifyDigest(results, 5);
      expect(customDigest).toContain('已省略前 55 行，仅展示最后 5 行');
      expect(customDigest).not.toContain('| line-55');
      expect(customDigest).toContain('| line-56');
      expect(customDigest).toContain('| line-60');
    });

    it('失败项无输出时标注 (无输出)', () => {
      const digest = formatVerifyDigest([
        {
          name: 'cargo-test',
          command: 'cargo test',
          ok: false,
          exitCode: 101,
          durationMs: 300,
          output: '   ',
        },
      ]);
      expect(digest).toContain('[FAIL] cargo-test');
      expect(digest).toContain('exit=101');
      expect(digest).toContain('(无输出)');
    });
  });
});
