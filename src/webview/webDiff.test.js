// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computeLineDiff, createWebDiff } from './webDiff.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const html = readFileSync(path.join(repoRoot, 'media', 'webview.html'), 'utf8');
const bodyHtml = html
  .slice(html.indexOf('<body>') + '<body>'.length, html.lastIndexOf('</body>'))
  .replace(/<script[\s\S]*?<\/script>/g, '');

describe('computeLineDiff', () => {
  it('纯新增（新建文件 / oldText 为空）', () => {
    const res = computeLineDiff('', 'line1\nline2');
    expect(res.additions).toBe(2);
    expect(res.deletions).toBe(0);
    expect(res.rows).toEqual([
      { kind: 'add', oldLine: null, newLine: 1, text: 'line1' },
      { kind: 'add', oldLine: null, newLine: 2, text: 'line2' },
    ]);
  });

  it('纯删除（newText 为空）', () => {
    const res = computeLineDiff('alpha\nbeta', '');
    expect(res.additions).toBe(0);
    expect(res.deletions).toBe(2);
    expect(res.rows).toEqual([
      { kind: 'del', oldLine: 1, newLine: null, text: 'alpha' },
      { kind: 'del', oldLine: 2, newLine: null, text: 'beta' },
    ]);
  });

  it('内容一致时仅输出 ctx 且增删计数均为 0（兼容 CRLF）', () => {
    const res = computeLineDiff('a\r\nb\r\nc', 'a\nb\nc');
    expect(res.additions).toBe(0);
    expect(res.deletions).toBe(0);
    expect(res.rows).toEqual([
      { kind: 'ctx', oldLine: 1, newLine: 1, text: 'a' },
      { kind: 'ctx', oldLine: 2, newLine: 2, text: 'b' },
      { kind: 'ctx', oldLine: 3, newLine: 3, text: 'c' },
    ]);
  });

  it('混合修改使用标准 LCS 并产出准确行号与增删统计', () => {
    const oldText = ['const a = 1;', 'const b = 2;', 'const c = 3;', 'return a + b + c;'].join(
      '\n',
    );
    const newText = [
      'const a = 1;',
      'const b = 20;',
      'const c = 3;',
      'const d = 4;',
      'return a + b + c + d;',
    ].join('\n');

    const res = computeLineDiff(oldText, newText);
    expect(res.additions).toBe(3);
    expect(res.deletions).toBe(2);
    expect(res.rows).toEqual([
      { kind: 'ctx', oldLine: 1, newLine: 1, text: 'const a = 1;' },
      { kind: 'del', oldLine: 2, newLine: null, text: 'const b = 2;' },
      { kind: 'add', oldLine: null, newLine: 2, text: 'const b = 20;' },
      { kind: 'ctx', oldLine: 3, newLine: 3, text: 'const c = 3;' },
      { kind: 'del', oldLine: 4, newLine: null, text: 'return a + b + c;' },
      { kind: 'add', oldLine: null, newLine: 4, text: 'const d = 4;' },
      { kind: 'add', oldLine: null, newLine: 5, text: 'return a + b + c + d;' },
    ]);
  });

  it('超大文本（总行数 > 1200）自动降级为前后缀剥离 + 顺序删/增块对比', () => {
    const prefix = Array.from({ length: 400 }, (_, i) => `head-${i}`);
    const suffix = Array.from({ length: 400 }, (_, i) => `tail-${i}`);
    const oldMid = ['old-a', 'common-mid', 'old-b'];
    const newMid = ['new-a', 'common-mid', 'new-b', 'new-c'];

    const oldText = [...prefix, ...oldMid, ...suffix].join('\n');
    const newText = [...prefix, ...newMid, ...suffix].join('\n');

    const start = Date.now();
    const res = computeLineDiff(oldText, newText);
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(200);
    // 降级后不跑 LCS，中段 3 行旧内容整块 del、4 行新内容整块 add，首尾各 400 行保持 ctx
    expect(res.deletions).toBe(3);
    expect(res.additions).toBe(4);
    expect(res.rows.length).toBe(400 + 3 + 4 + 400);
    expect(res.rows[399]).toEqual({ kind: 'ctx', oldLine: 400, newLine: 400, text: 'head-399' });
    expect(res.rows[400]).toEqual({ kind: 'del', oldLine: 401, newLine: null, text: 'old-a' });
    expect(res.rows[402]).toEqual({ kind: 'del', oldLine: 403, newLine: null, text: 'old-b' });
    expect(res.rows[403]).toEqual({ kind: 'add', oldLine: null, newLine: 401, text: 'new-a' });
    expect(res.rows[406]).toEqual({ kind: 'add', oldLine: null, newLine: 404, text: 'new-c' });
    expect(res.rows[407]).toEqual({ kind: 'ctx', oldLine: 404, newLine: 405, text: 'tail-0' });
  });
});

describe('createWebDiff', () => {
  /** @type {any[]} */
  let posted;
  /** @type {ReturnType<typeof createWebDiff>} */
  let api;

  beforeEach(() => {
    document.body.innerHTML = bodyHtml;
    posted = [];
    api = createWebDiff({
      vscode: { postMessage: (msg) => posted.push(msg) },
    });
  });

  it('openWebDiff 渲染文件名、说明、+N/-M 统计与带行号和符号的 Diff 列表', () => {
    api.openWebDiff({
      patchId: 'patch_1',
      path: 'src/demo.ts',
      description: '更新返回值',
      oldContent: 'export const x = 1;\nexport const y = 2;',
      newContent: 'export const x = 1;\nexport const y = 3;\nexport const z = 4;',
    });

    const modal = document.getElementById('web-diff-modal');
    expect(modal.hidden).toBe(false);
    expect(api.isWebDiffOpen()).toBe(true);
    expect(document.getElementById('web-diff-title').textContent).toBe('src/demo.ts');
    expect(document.getElementById('web-diff-desc').hidden).toBe(false);
    expect(document.getElementById('web-diff-desc').textContent).toBe('更新返回值');
    expect(document.getElementById('web-diff-stats').textContent).toBe('+2 / -1');

    const rows = [...document.querySelectorAll('#web-diff-body .web-diff-row')];
    expect(rows).toHaveLength(4);
    expect(rows[0].className).toContain('web-diff-row-ctx');
    expect(rows[0].querySelector('.web-diff-sign').textContent).toBe(' ');
    expect(rows[0].querySelector('.web-diff-ln-old').textContent).toBe('1');
    expect(rows[0].querySelector('.web-diff-ln-new').textContent).toBe('1');

    expect(rows[1].className).toContain('web-diff-row-del');
    expect(rows[1].querySelector('.web-diff-sign').textContent).toBe('-');
    expect(rows[1].querySelector('.web-diff-ln-old').textContent).toBe('2');
    expect(rows[1].querySelector('.web-diff-ln-new').textContent).toBe('');

    expect(rows[2].className).toContain('web-diff-row-add');
    expect(rows[2].querySelector('.web-diff-sign').textContent).toBe('+');
    expect(rows[2].querySelector('.web-diff-ln-old').textContent).toBe('');
    expect(rows[2].querySelector('.web-diff-ln-new').textContent).toBe('2');
  });

  it('点击「应用此补丁」发送 patch.accept 并关闭清空浮层', () => {
    api.openWebDiff({
      patchId: 'patch_accept_1',
      path: 'a.js',
      oldContent: 'a',
      newContent: 'b',
    });

    document.getElementById('btn-web-diff-accept').click();

    expect(posted).toEqual([{ kind: 'patch.accept', patchId: 'patch_accept_1' }]);
    expect(document.getElementById('web-diff-modal').hidden).toBe(true);
    expect(document.getElementById('web-diff-body').textContent).toBe('');
  });

  it('点击「拒绝此补丁」发送 patch.reject 并关闭清空浮层', () => {
    api.openWebDiff({
      patchId: 'patch_reject_1',
      path: 'a.js',
      oldContent: 'a',
      newContent: 'b',
    });

    document.getElementById('btn-web-diff-reject').click();

    expect(posted).toEqual([{ kind: 'patch.reject', patchId: 'patch_reject_1' }]);
    expect(document.getElementById('web-diff-modal').hidden).toBe(true);
    expect(document.getElementById('web-diff-body').textContent).toBe('');
  });

  it('点击关闭按钮或遮罩层会隐藏并清空浮层且不发送审批消息', () => {
    api.openWebDiff({ patchId: 'patch_close', path: 'c.js', oldContent: '1', newContent: '2' });
    document.getElementById('btn-web-diff-close').click();
    expect(document.getElementById('web-diff-modal').hidden).toBe(true);
    expect(document.getElementById('web-diff-body').textContent).toBe('');
    expect(posted).toEqual([]);

    api.openWebDiff({ patchId: 'patch_bg', path: 'd.js', oldContent: '1', newContent: '2' });
    document.getElementById('web-diff-backdrop').click();
    expect(document.getElementById('web-diff-modal').hidden).toBe(true);
    expect(posted).toEqual([]);
  });

  it('downloadExportedMarkdown 使用 Blob + <a download> 触发下载并回收 ObjectURL', () => {
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const createSpy = vi.fn(() => 'blob:mock-md-url');
    const revokeSpy = vi.fn();
    URL.createObjectURL = createSpy;
    URL.revokeObjectURL = revokeSpy;

    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
      expect(this.download).toBe('codehelm-sess_1.md');
      expect(this.href).toBe('blob:mock-md-url');
    });

    try {
      const ok = api.downloadExportedMarkdown({
        filename: 'codehelm-sess_1.md',
        content: '# 会话导出\n\n你好',
      });
      expect(ok).toBe(true);
      expect(createSpy).toHaveBeenCalledTimes(1);
      const blobArg = createSpy.mock.calls[0][0];
      expect(blobArg).toBeInstanceOf(Blob);
      expect(blobArg.type).toBe('text/markdown;charset=utf-8');
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-md-url');
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('downloadExportedMarkdown 在无 URL.createObjectURL 环境安全降级不抛错', () => {
    const origCreate = URL.createObjectURL;
    // @ts-expect-error 模拟无 createObjectURL 的测试环境
    URL.createObjectURL = undefined;
    try {
      expect(() =>
        api.downloadExportedMarkdown({ filename: 'test.md', content: '# ok' }),
      ).not.toThrow();
      expect(api.downloadExportedMarkdown({ filename: 'test.md', content: '# ok' })).toBe(false);
    } finally {
      URL.createObjectURL = origCreate;
    }
  });
});
