// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCommandPalette, filterCommands } from './commandPalette.js';

function buildPaletteDom() {
  document.body.innerHTML = `
    <div id="wb-cmd-palette" class="wb-cmd-palette" hidden>
      <div class="wb-cmd-backdrop" data-cmd-backdrop="true"></div>
      <div class="wb-cmd-dialog">
        <input id="wb-cmd-input" type="text" />
        <div id="wb-cmd-list" role="listbox"></div>
      </div>
    </div>
  `;
}

describe('filterCommands', () => {
  const sample = [
    { id: 'new', label: '新建会话', group: '会话', keywords: ['chat', 'session'], run: vi.fn() },
    {
      id: 'theme',
      label: '切换深色 / 浅色主题',
      group: '外观',
      keywords: ['dark', 'light'],
      run: vi.fn(),
    },
    {
      id: 'verify',
      label: '运行工程校验',
      group: '工程',
      keywords: ['test', 'lint'],
      run: vi.fn(),
    },
  ];

  it('空查询返回全部命令', () => {
    expect(filterCommands(sample, '')).toHaveLength(3);
    expect(filterCommands(sample, '   ')).toHaveLength(3);
  });

  it('支持按 label / keywords / group 实时模糊子串过滤', () => {
    expect(filterCommands(sample, '校验').map((c) => c.id)).toEqual(['verify']);
    expect(filterCommands(sample, 'dark').map((c) => c.id)).toEqual(['theme']);
    expect(filterCommands(sample, '会话').map((c) => c.id)).toEqual(['new']);
    expect(filterCommands(sample, '工程 lint').map((c) => c.id)).toEqual(['verify']);
    // 模糊子序列匹配
    expect(filterCommands(sample, 'dk').map((c) => c.id)).toEqual(['theme']);
  });
});

describe('createCommandPalette', () => {
  /** @type {ReturnType<typeof createCommandPalette> | null} */
  let palette = null;

  beforeEach(() => {
    buildPaletteDom();
  });

  afterEach(() => {
    if (palette) {
      palette.dispose();
      palette = null;
    }
  });

  it('支持 Ctrl+K / Cmd+K 快捷键唤起与切换，且不干扰其他快捷键', () => {
    const runA = vi.fn();
    palette = createCommandPalette({
      getCommands: () => [{ id: 'a', label: '新建会话', group: '会话', run: runA }],
    });

    expect(palette.isOpen()).toBe(false);

    // 无关快捷键不触发
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true }),
    );
    expect(palette.isOpen()).toBe(false);

    // Ctrl+K 打开
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }),
    );
    expect(palette.isOpen()).toBe(true);
    expect(document.getElementById('wb-cmd-palette').hidden).toBe(false);

    // Cmd+K 关闭
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'K', metaKey: true, bubbles: true }),
    );
    expect(palette.isOpen()).toBe(false);
  });

  it('支持实时过滤、方向键上下循环选择与 Enter 执行并关闭', () => {
    const runNew = vi.fn();
    const runVerify = vi.fn();
    const runExport = vi.fn();
    const onClose = vi.fn();

    palette = createCommandPalette({
      getCommands: () => [
        { id: 'new', label: '新建会话', group: '会话', keywords: ['session'], run: runNew },
        {
          id: 'verify',
          label: '运行工程校验',
          group: '工程',
          keywords: ['verify'],
          run: runVerify,
        },
        { id: 'export', label: '导出执行轨迹', group: '导出', keywords: ['trace'], run: runExport },
      ],
      onClose,
    });

    palette.open();
    const input = /** @type {HTMLInputElement} */ (document.getElementById('wb-cmd-input'));
    const list = document.getElementById('wb-cmd-list');
    expect(list.querySelectorAll('.wb-cmd-item')).toHaveLength(3);

    // 默认选中第 0 项，ArrowDown 选第 1 项，再 ArrowDown 选第 2 项，再 ArrowUp 回到第 1 项
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(list.querySelectorAll('.wb-cmd-item')[1].classList.contains('active')).toBe(true);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(list.querySelectorAll('.wb-cmd-item')[2].classList.contains('active')).toBe(true);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(list.querySelectorAll('.wb-cmd-item')[1].classList.contains('active')).toBe(true);

    // Enter 执行当前选中项（verify）并关闭
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(runVerify).toHaveBeenCalledTimes(1);
    expect(runNew).not.toHaveBeenCalled();
    expect(palette.isOpen()).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 重新打开后输入过滤词并回车执行
    palette.open();
    input.value = 'trace';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(list.querySelectorAll('.wb-cmd-item')).toHaveLength(1);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(runExport).toHaveBeenCalledTimes(1);
  });

  it('支持 Esc 与点击遮罩关闭，且安全渲染不可信文本（无 HTML 注入）', () => {
    const onClose = vi.fn();
    palette = createCommandPalette({
      getCommands: () => [
        { id: 'xss', label: '<img src=x onerror=alert(1)>', group: '<b>安全</b>', run: vi.fn() },
      ],
      onClose,
    });

    palette.open();
    const list = document.getElementById('wb-cmd-list');
    expect(list.querySelector('img')).toBeNull();
    expect(list.querySelector('b')).toBeNull();
    expect(list.textContent).toContain('<img src=x onerror=alert(1)>');

    // Esc 关闭
    const input = document.getElementById('wb-cmd-input');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(palette.isOpen()).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 点击遮罩关闭
    palette.open();
    const backdrop = document.querySelector('.wb-cmd-backdrop');
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(palette.isOpen()).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
