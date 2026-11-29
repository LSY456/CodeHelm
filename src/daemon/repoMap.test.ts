import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractFileSymbols, RepoMapIndex } from './repoMap';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): string {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      // diffsonar-ignore: 临时测试目录清理失败不影响断言
      void err;
    }
  }
});

describe('extractFileSymbols：多语言顶层符号提取', () => {
  it('提取 TypeScript / JavaScript 的类、接口、类型、函数与导出常量', () => {
    const src = [
      'export interface UserProfile { id: string }',
      'export type Role = "admin" | "user";',
      'export class AuthService {',
      '  login() {}',
      '}',
      'export async function refreshToken() {}',
      'export const DEFAULT_TTL = 60;',
    ].join('\n');
    const syms = extractFileSymbols(src, 'ts');
    expect(syms).toContain('interface UserProfile');
    expect(syms).toContain('type Role');
    expect(syms).toContain('class AuthService');
    expect(syms).toContain('fn refreshToken');
    expect(syms).toContain('const DEFAULT_TTL');
  });

  it('提取 Python、Go、Rust 与 Markdown 顶层符号', () => {
    expect(extractFileSymbols('class Worker:\n  pass\nasync def run_job():\n  pass', 'py')).toEqual(
      ['class Worker', 'def run_job'],
    );
    expect(extractFileSymbols('type Server struct {}\nfunc (s *Server) Start() {}', 'go')).toEqual([
      'struct Server',
      'func Start',
    ]);
    expect(extractFileSymbols('pub struct Engine;\npub async fn execute() {}', 'rs')).toEqual([
      'struct Engine',
      'fn execute',
    ]);
    expect(extractFileSymbols('# Architecture\n## Protocol\n### Detail', 'md')).toEqual([
      '# Architecture',
      '## Protocol',
    ]);
  });
});

describe('RepoMapIndex：增量缓存、安全护栏与相关性排序', () => {
  it('自动忽略非源码与私有目录，并跳过二进制文件', async () => {
    const root = makeTempDir('codehelm-repomap-');
    writeFile(root, 'src/app.ts', 'export function bootstrap() {}\n');
    writeFile(root, 'node_modules/pkg/index.js', 'export function ignoredPkg() {}\n');
    writeFile(root, '.codehelm/secret.ts', 'export const leaked = 1;\n');
    writeFile(root, '.specify/template.md', '# Spec Template\n');
    writeFile(root, 'dist/bundle.js', 'export const built = 1;\n');
    // 带 NUL 字节的伪装 .ts 二进制文件
    fs.writeFileSync(path.join(root, 'src/bin.ts'), Buffer.from([0x61, 0x00, 0x62]));

    const index = new RepoMapIndex([root]);
    const snap = await index.build();
    expect(snap).toBeDefined();
    expect(snap!.totalIndexed).toBe(1);
    expect(snap!.section).toContain('src/app.ts');
    expect(snap!.section).toContain('fn bootstrap');
    expect(snap!.section).not.toContain('node_modules');
    expect(snap!.section).not.toContain('.codehelm');
    expect(snap!.section).not.toContain('.specify');
    expect(snap!.section).not.toContain('dist/bundle.js');
    expect(snap!.section).not.toContain('bin.ts');
  });

  it('空工作区返回 undefined，不向提示词追加噪音', async () => {
    const root = makeTempDir('codehelm-repomap-empty-');
    const index = new RepoMapIndex([root]);
    expect(await index.build()).toBeUndefined();
  });

  it('二次构建命中增量缓存，仅在文件改动后重解析', async () => {
    const root = makeTempDir('codehelm-repomap-cache-');
    const fileA = writeFile(root, 'src/a.ts', 'export function alpha() {}\n');
    writeFile(root, 'src/b.ts', 'export function beta() {}\n');

    const index = new RepoMapIndex([root]);
    const first = await index.build();
    expect(first!.reparsed).toBe(2);
    expect(first!.cacheHits).toBe(0);

    const second = await index.build();
    expect(second!.cacheHits).toBe(2);
    expect(second!.reparsed).toBe(0);

    // 改写文件 A 并推进 mtime，验证仅 A 重解析而 B 命中缓存
    fs.writeFileSync(fileA, 'export function alphaV2() {}\n', 'utf8');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(fileA, future, future);

    const third = await index.build();
    expect(third!.cacheHits).toBe(1);
    expect(third!.reparsed).toBe(1);
    expect(third!.section).toContain('fn alphaV2');
  });

  it('超出字符预算时按提示词与附件相关性优先保留并标注省略文件数', async () => {
    const root = makeTempDir('codehelm-repomap-rank-');
    for (let i = 0; i < 30; i++) {
      writeFile(
        root,
        `src/modules/mod_${String(i).padStart(2, '0')}.ts`,
        `export function handler_${i}() {}\nexport class Service_${i} {}\n`,
      );
    }
    writeFile(
      root,
      'src/billing/invoiceCalculator.ts',
      'export function calculateInvoiceTotal() {}\n',
    );

    const index = new RepoMapIndex([root]);
    const snap = await index.build({
      prompt: '请帮我排查 invoiceCalculator 的金额计算 bug',
      maxChars: 500,
    });
    expect(snap).toBeDefined();
    expect(snap!.truncated).toBe(true);
    expect(snap!.omittedFiles).toBeGreaterThan(0);
    expect(snap!.chars).toBeLessThanOrEqual(500);
    expect(snap!.section).toContain('src/billing/invoiceCalculator.ts');
    expect(snap!.section).toContain('已按预算省略');
  });

  it('多根工作区按根标签区分同名文件，子目录查询拒绝越界路径', async () => {
    const rootA = makeTempDir('codehelm-repomap-a-');
    const rootB = makeTempDir('codehelm-repomap-b-');
    const outside = makeTempDir('codehelm-repomap-out-');
    writeFile(rootA, 'src/index.ts', 'export function startA() {}\n');
    writeFile(rootB, 'src/index.ts', 'export function startB() {}\n');
    writeFile(outside, 'secret.ts', 'export const topSecret = true;\n');

    const index = new RepoMapIndex([rootA, rootB]);
    const snap = await index.build();
    expect(snap!.totalIndexed).toBe(2);
    expect(snap!.section).toContain(`[${path.basename(rootA)}] src/index.ts`);
    expect(snap!.section).toContain(`[${path.basename(rootB)}] src/index.ts`);

    await expect(index.build({ subpath: outside })).rejects.toThrow(/越界|工作区/);
  });

  it('拒绝指向工作区外的符号链接文件', async () => {
    const root = makeTempDir('codehelm-repomap-sym-');
    const outside = makeTempDir('codehelm-repomap-symout-');
    const target = writeFile(outside, 'leak.ts', 'export const leakedSecret = 42;\n');
    writeFile(root, 'src/safe.ts', 'export const safe = 1;\n');

    const linkPath = path.join(root, 'src/escape.ts');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(target, linkPath);
      symlinkCreated = true;
    } catch (err) {
      // diffsonar-ignore: Windows 无符号链接权限时跳过符号链接断言，仍验证安全文件正常索引
      void err;
    }

    const index = new RepoMapIndex([root]);
    const snap = await index.build();
    expect(snap!.section).toContain('src/safe.ts');
    if (symlinkCreated) {
      expect(snap!.section).not.toContain('escape.ts');
      expect(snap!.section).not.toContain('leakedSecret');
    }
  });

  it('严格执行 workspaceRoots ∩ allowedDirs 交集护栏（全量扫描、子目录与无效白名单）', async () => {
    const root = makeTempDir('codehelm-repomap-allowed-');
    const outside = makeTempDir('codehelm-repomap-outside-');
    writeFile(root, 'packages/public/api.ts', 'export function publicApi() {}\n');
    writeFile(root, 'packages/private/secret.ts', 'export function privateSecret() {}\n');
    writeFile(outside, 'external.ts', 'export function externalOnly() {}\n');

    const publicDir = path.join(root, 'packages/public');
    const privateDir = path.join(root, 'packages/private');
    const index = new RepoMapIndex([root]);

    // 全量扫描只包含 allowedDirs 交集内的文件，绝不泄漏 private
    const restricted = await index.build({ allowedDirs: [publicDir] });
    expect(restricted).toBeDefined();
    expect(restricted!.totalIndexed).toBe(1);
    expect(restricted!.section).toContain('packages/public/api.ts');
    expect(restricted!.section).not.toContain('private');

    // subpath 指向 allowedDirs 之外（即便在工作区内）必须拒绝
    await expect(index.build({ subpath: privateDir, allowedDirs: [publicDir] })).rejects.toThrow(
      /allowedDirs|越界/,
    );

    // subpath 指向工作区外（即便在 allowedDirs 中）也必须拒绝（交集而非并集）
    await expect(index.build({ subpath: outside, allowedDirs: [outside] })).rejects.toThrow(
      /越界|工作区/,
    );

    // allowedDirs 全部无效或与工作区无交集时 fail-closed 返回 undefined
    expect(await index.build({ allowedDirs: [outside] })).toBeUndefined();
    expect(await index.build({ allowedDirs: [path.join(root, 'does-not-exist')] })).toBeUndefined();
  });
});
