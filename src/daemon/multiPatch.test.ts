import { describe, expect, it } from 'vitest';
import { applyMultiPatch, normalizePatchEdits } from './multiPatch';

describe('normalizePatchEdits', () => {
  it('向后兼容单块 { search, replace, replaceAll? }', () => {
    const res1 = normalizePatchEdits({ search: 'foo', replace: 'bar' });
    expect(res1).toEqual({
      ok: true,
      edits: [{ search: 'foo', replace: 'bar' }],
    });

    const res2 = normalizePatchEdits({
      search: 'foo',
      replace: '',
      replaceAll: true,
      edits: undefined,
    });
    expect(res2).toEqual({
      ok: true,
      edits: [{ search: 'foo', replace: '', replaceAll: true }],
    });
  });

  it('支持多块 { edits } 归一化', () => {
    const res = normalizePatchEdits({
      edits: [
        { search: 'a', replace: 'b' },
        { search: 'c', replace: 'd', replaceAll: true },
      ],
    });
    expect(res).toEqual({
      ok: true,
      edits: [
        { search: 'a', replace: 'b' },
        { search: 'c', replace: 'd', replaceAll: true },
      ],
    });
  });

  it('拒绝单块中的空 search、非字符串 replace 或非布尔 replaceAll', () => {
    const emptySearch = normalizePatchEdits({ search: '', replace: 'x' });
    expect(emptySearch.ok).toBe(false);

    const missingSearch = normalizePatchEdits({ replace: 'x' });
    expect(missingSearch.ok).toBe(false);

    const badReplace = normalizePatchEdits({ search: 'a', replace: 123 });
    expect(badReplace.ok).toBe(false);

    const missingReplace = normalizePatchEdits({ search: 'a' });
    expect(missingReplace.ok).toBe(false);

    const badReplaceAll = normalizePatchEdits({ search: 'a', replace: 'b', replaceAll: 'yes' });
    expect(badReplaceAll.ok).toBe(false);
  });

  it('拒绝非数组或空数组 edits，并明确指出第几个 edit 有误', () => {
    expect(normalizePatchEdits({ edits: [] }).ok).toBe(false);
    expect(normalizePatchEdits({ edits: null }).ok).toBe(false);
    expect(normalizePatchEdits({ edits: 'invalid' }).ok).toBe(false);

    const secondEmptySearch = normalizePatchEdits({
      edits: [
        { search: 'ok', replace: 'fine' },
        { search: '', replace: 'bad' },
      ],
    });
    expect(secondEmptySearch.ok).toBe(false);
    if (!secondEmptySearch.ok) {
      expect(secondEmptySearch.error).toMatch(/edits\[1\]|第 2 个/);
    }

    const thirdBadReplace = normalizePatchEdits({
      edits: [
        { search: 'a', replace: 'b' },
        { search: 'c', replace: 'd' },
        { search: 'e', replace: null },
      ],
    });
    expect(thirdBadReplace.ok).toBe(false);
    if (!thirdBadReplace.ok) {
      expect(thirdBadReplace.error).toMatch(/edits\[2\]|第 3 个/);
    }

    const nonObjectItem = normalizePatchEdits({
      edits: [{ search: 'a', replace: 'b' }, 'not-an-object'],
    });
    expect(nonObjectItem.ok).toBe(false);
    if (!nonObjectItem.ok) {
      expect(nonObjectItem.error).toMatch(/edits\[1\]|第 2 个/);
    }
  });
});

describe('applyMultiPatch', () => {
  it('单块精确替换返回完整内容且不触发换行归一化', () => {
    const src = 'const a = 1;\nconst b = 2;\n';
    const res = applyMultiPatch(src, [{ search: 'const b = 2;', replace: 'const b = 20;' }]);
    expect(res).toEqual({
      ok: true,
      content: 'const a = 1;\nconst b = 20;\n',
      appliedCount: 1,
      normalizedLineEndings: false,
    });
  });

  it('多块按顺序原子修改，后块可基于前块结果匹配且保留 $ 字符', () => {
    const src = 'alpha\nbeta\ngamma\n';
    const res = applyMultiPatch(src, [
      { search: 'alpha', replace: 'ALPHA_1' },
      { search: 'ALPHA_1\nbeta', replace: 'ALPHA_2\nBETA_$1_$&' },
      { search: 'gamma', replace: '' },
    ]);
    expect(res).toEqual({
      ok: true,
      content: 'ALPHA_2\nBETA_$1_$&\n\n',
      appliedCount: 3,
      normalizedLineEndings: false,
    });
  });

  it('任意一块失败则整体原子失败，绝不返回半截内容', () => {
    const src = 'line1\nline2\nline3\n';
    const res = applyMultiPatch(src, [
      { search: 'line1', replace: 'MODIFIED_LINE1' },
      { search: 'not_exists', replace: 'X' },
      { search: 'line3', replace: 'MODIFIED_LINE3' },
    ]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.failedIndex).toBe(1);
      expect('content' in res).toBe(false);
    }
    expect(src).toBe('line1\nline2\nline3\n');
  });

  it('自动兼容 CRLF 原文件与 LF search，并保持 CRLF 主换行符还原写回', () => {
    const src = 'first\r\nsecond\r\nthird\r\n';
    const res = applyMultiPatch(src, [{ search: 'second\nthird', replace: 'SECOND\nTHIRD' }]);
    expect(res).toEqual({
      ok: true,
      content: 'first\r\nSECOND\r\nTHIRD\r\n',
      appliedCount: 1,
      normalizedLineEndings: true,
    });
  });

  it('自动兼容 LF 原文件与 CRLF search，并保持 LF 主换行符还原写回', () => {
    const src = 'first\nsecond\nthird\n';
    const res = applyMultiPatch(src, [{ search: 'second\r\nthird', replace: 'SECOND\r\nTHIRD' }]);
    expect(res).toEqual({
      ok: true,
      content: 'first\nSECOND\nTHIRD\n',
      appliedCount: 1,
      normalizedLineEndings: true,
    });
  });

  it('混合换行符文件以主导换行符还原写回', () => {
    const src = 'a\r\nb\r\nc\r\nd\ne\r\n';
    const res = applyMultiPatch(src, [{ search: 'c\nd\ne', replace: 'C\nD\nE' }]);
    expect(res).toEqual({
      ok: true,
      content: 'a\r\nb\r\nC\r\nD\r\nE\r\n',
      appliedCount: 1,
      normalizedLineEndings: true,
    });
  });

  it('单块命中多处且未传 replaceAll 时拒绝并列出全部 1-based 行号', () => {
    const src = 'header\nconst x = 1;\nmiddle\nother\nconst x = 1;\nfooter\n';
    const res = applyMultiPatch(src, [{ search: 'const x = 1;', replace: 'const x = 2;' }]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.failedIndex).toBe(0);
      expect(res.error).toContain('2');
      expect(res.error).toContain('5');
      expect(res.error).toContain('replaceAll');
    }
  });

  it('CRLF 文件下 LF search 命中多处时同样拒绝并报出全部行号', () => {
    const src = 'top\r\nfoo\r\nbar\r\nmid\r\nfoo\r\nbar\r\nend\r\n';
    const res = applyMultiPatch(src, [{ search: 'foo\nbar', replace: 'baz\nqux' }]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.failedIndex).toBe(0);
      expect(res.error).toContain('2');
      expect(res.error).toContain('5');
    }
  });

  it('开启 replaceAll: true 可替换全部命中（含 CRLF 归一化路径）', () => {
    const src = 'top\r\nfoo\r\nbar\r\nmid\r\nfoo\r\nbar\r\nend\r\n';
    const res = applyMultiPatch(src, [
      { search: 'foo\nbar', replace: 'baz\n$1', replaceAll: true },
    ]);
    expect(res).toEqual({
      ok: true,
      content: 'top\r\nbaz\r\n$1\r\nmid\r\nbaz\r\n$1\r\nend\r\n',
      appliedCount: 1,
      normalizedLineEndings: true,
    });
  });

  it('失配时按去首尾空白行重合度定位最接近行，并返回带行号的 ±2 行片段', () => {
    const lines = [
      'import fs from "fs";',
      'import path from "path";',
      '',
      'function unrelated() {',
      '  return 0;',
      '}',
      '',
      '// before target',
      'function computeScore(items: number[]) {',
      '  let sum = 0;',
      '  for (const item of items) {',
      '    sum += item;',
      '  }',
      '  return sum;',
      '}',
      '// after target',
    ];
    const src = lines.join('\n');
    const search = [
      '',
      '    function computeScore(items: number[]) {',
      '      let sum = 100;',
      '      for (const item of items) {',
      '        sum += item;',
      '      }',
      '      return sum;',
      '    }',
      '',
    ].join('\n');

    const res = applyMultiPatch(src, [{ search, replace: 'replaced' }]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.failedIndex).toBe(0);
      expect(res.closestLine).toBe(9);
      expect(res.closestSnippet).toBeDefined();
      const snippet = res.closestSnippet!;
      expect(snippet.length).toBeLessThanOrEqual(600);
      expect(snippet).toContain(' 7 | ');
      expect(snippet).toContain(' 8 | // before target');
      expect(snippet).toContain(' 9 | function computeScore(items: number[]) {');
      expect(snippet).toContain('10 |   let sum = 0;');
      expect(snippet).toContain('11 |   for (const item of items) {');
      expect(snippet).not.toContain('12 | ');
    }
  });

  it('整行均未精确命中时按相似度兜底定位最接近行', () => {
    const src = [
      'const alpha = 1;',
      'const beta = 2;',
      'function calculateTotalAmount(orderItems) {',
      '  return 42;',
      '}',
    ].join('\n');

    const res = applyMultiPatch(src, [
      { search: 'function calculateTotalAmont(orderItem) {', replace: 'x' },
    ]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.closestLine).toBe(3);
      expect(res.closestSnippet).toContain('3 | function calculateTotalAmount(orderItems) {');
    }
  });

  it('失配上下文片段在超长行下严格截断至 <= 600 字符', () => {
    const longText = 'x'.repeat(400);
    const src = [
      `line1 ${longText}`,
      `line2 ${longText}`,
      `target_anchor ${longText}`,
      `line4 ${longText}`,
      `line5 ${longText}`,
    ].join('\n');

    const res = applyMultiPatch(src, [
      { search: `target_anchor ${'y'.repeat(400)}`, replace: 'z' },
    ]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.closestLine).toBe(3);
      expect(res.closestSnippet).toBeDefined();
      expect(res.closestSnippet!.length).toBeLessThanOrEqual(600);
      expect(res.closestSnippet).toContain('3 | target_anchor');
    }
  });

  it('直接传入空 edits 或非法 edit 项时原子报错', () => {
    const emptyRes = applyMultiPatch('abc', []);
    expect(emptyRes).toEqual({
      ok: false,
      error: 'edits 不能为空数组',
      failedIndex: 0,
    });

    const badEditRes = applyMultiPatch('abc', [
      { search: 'a', replace: 'A' },
      { search: '', replace: 'B' },
    ]);
    expect(badEditRes.ok).toBe(false);
    if (!badEditRes.ok) {
      expect(badEditRes.failedIndex).toBe(1);
    }
  });
});
