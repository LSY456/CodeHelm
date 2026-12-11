// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchPanels, formatCacheHitRate, renderTodoBar } from './workbenchPanels.js';

function buildWorkbenchDom() {
  document.body.className = '';
  document.body.innerHTML = `
    <div id="wb-app">
      <aside id="wb-sidebar-left">
        <span id="wb-workspace-name"></span>
        <span id="wb-workspace-path"></span>
        <section id="wb-active-sessions-section">
          <div class="wb-active-sessions-head">
            <span class="wb-active-sessions-title">活跃会话</span>
            <span id="wb-active-sessions-count">0</span>
            <button id="wb-btn-new-concurrent" type="button">+ 并行</button>
          </div>
          <div id="wb-active-sessions" role="list"></div>
        </section>
        <button id="btn-theme-toggle" type="button">主题</button>
      </aside>
      <main id="wb-main-center">
        <button id="btn-toggle-left" type="button">左栏</button>
        <span id="wb-git-branch" hidden></span>
        <button id="btn-toggle-right" type="button">右栏</button>
        <div id="mention-staging" hidden></div>
        <button id="btn-add-workspace" type="button" aria-expanded="false">添加工作区</button>
        <div id="workspace-popover" hidden>
          <button id="wb-btn-workspace-browse" type="button">浏览</button>
          <input id="wb-workspace-input" type="text" />
          <button id="wb-btn-workspace-confirm" type="button">切换</button>
          <div id="wb-workspace-recent-wrap" hidden>
            <div id="wb-workspace-recent"></div>
          </div>
        </div>
        <section id="wb-todo-bar" hidden>
          <div class="wb-todo-head">
            <span id="wb-todo-progress">任务进度 0/0</span>
            <span id="wb-todo-current"></span>
            <span id="wb-todo-subagent" hidden></span>
            <button id="wb-todo-toggle" type="button" aria-expanded="false">展开</button>
          </div>
          <div id="wb-todo-list" hidden></div>
        </section>
        <textarea id="input"></textarea>
        <button id="wb-inline-metrics" type="button"></button>
      </main>
      <div id="wb-resizer-right"></div>
      <aside id="wb-sidebar-right" style="width: 420px;">
        <div class="wb-tabs">
          <button class="wb-tab-btn active" data-tab="files" type="button">文件</button>
          <button class="wb-tab-btn" data-tab="changes" type="button">变更</button>
          <button class="wb-tab-btn" data-tab="trace" type="button">迹线</button>
          <button class="wb-tab-btn" data-tab="ops" type="button">终端 &amp; 服务</button>
        </div>
        <section id="wb-pane-files">
          <button id="wb-btn-fs-refresh" type="button">刷新</button>
          <div id="wb-file-tree"></div>
          <div id="wb-file-preview" hidden>
            <span id="wb-file-preview-title"></span>
            <button id="wb-btn-mention-file" type="button">@ 引用</button>
            <div id="wb-file-preview-body"></div>
          </div>
        </section>
        <section id="wb-pane-changes" hidden>
          <button id="wb-btn-git-refresh" type="button">刷新 Git</button>
          <div id="wb-git-files"></div>
          <div id="wb-inline-diff" hidden>
            <span id="wb-inline-diff-title"></span>
            <span id="wb-inline-diff-stats"></span>
            <div id="wb-inline-diff-actions" hidden></div>
            <div id="wb-inline-diff-body"></div>
          </div>
        </section>
        <section id="wb-pane-trace" hidden>
          <div id="wb-cost-cards"></div>
        </section>
        <section id="wb-pane-ops" hidden>
          <button id="wb-btn-verify-run" type="button">运行校验</button>
          <button id="wb-btn-term-clear" type="button">清空</button>
          <div id="wb-terminal-log"></div>
          <button id="wb-btn-hooks-reload" type="button">重载钩子</button>
          <button id="wb-btn-services-refresh" type="button">刷新</button>
          <button id="wb-btn-export-md" type="button">导出 MD</button>
          <button id="wb-btn-export-json" type="button">导出 JSON</button>
          <div id="wb-services-list"></div>
        </section>
      </aside>
    </div>
  `;
}

function makeCtx(extraState = {}) {
  const posted = [];
  const ctx = {
    vscode: {
      postMessage: vi.fn((msg) => posted.push(msg)),
    },
    dom: {
      mentionStaging: document.getElementById('mention-staging'),
      inputEl: document.getElementById('input'),
    },
    state: {
      stagedMentions: [],
      usageRecords: [],
      ...extraState,
    },
    api: {},
  };
  return { ctx, posted };
}

beforeEach(() => {
  localStorage.clear();
  buildWorkbenchDom();
});

describe('formatCacheHitRate', () => {
  it('prompt 为 0 或非法值时返回 —', () => {
    expect(formatCacheHitRate(0, 0)).toBe('—');
    expect(formatCacheHitRate(-10, 5)).toBe('—');
    expect(formatCacheHitRate(Number.NaN, 10)).toBe('—');
  });

  it('cached 为 0 或非法值时返回 0%', () => {
    expect(formatCacheHitRate(1000, 0)).toBe('0%');
    expect(formatCacheHitRate(1000, -5)).toBe('0%');
    expect(formatCacheHitRate(1000, Number.NaN)).toBe('0%');
  });

  it('正确计算百分比并在 100% 封顶', () => {
    expect(formatCacheHitRate(1000, 500)).toBe('50%');
    expect(formatCacheHitRate(300, 100)).toBe('33.3%');
    expect(formatCacheHitRate(1000, 1500)).toBe('100%');
  });
});

describe('主题切换与三栏折叠/拖拽/Tab 切换', () => {
  it('默认暗色，点击 #btn-theme-toggle 切换浅色并持久化到 localStorage', () => {
    const { ctx } = makeCtx();
    createWorkbenchPanels(ctx);

    expect(document.body.classList.contains('wb-light')).toBe(false);

    const btn = document.getElementById('btn-theme-toggle');
    btn.click();
    expect(document.body.classList.contains('wb-light')).toBe(true);
    expect(localStorage.getItem('codehelm.web.theme')).toBe('light');

    btn.click();
    expect(document.body.classList.contains('wb-light')).toBe(false);
    expect(localStorage.getItem('codehelm.web.theme')).toBe('dark');
  });

  it('初始化时自动恢复 localStorage 中保存的浅色主题', () => {
    localStorage.setItem('codehelm.web.theme', 'light');
    const { ctx } = makeCtx();
    createWorkbenchPanels(ctx);

    expect(document.body.classList.contains('wb-light')).toBe(true);
  });

  it('左右栏折叠、右栏拖拽调宽（280–720px）与 3 个 Tab 切换正常', () => {
    const { ctx } = makeCtx();
    createWorkbenchPanels(ctx);

    const left = document.getElementById('wb-sidebar-left');
    const right = document.getElementById('wb-sidebar-right');
    document.getElementById('btn-toggle-left').click();
    expect(left.classList.contains('collapsed')).toBe(true);
    document.getElementById('btn-toggle-right').click();
    expect(right.classList.contains('collapsed')).toBe(true);

    // 拖拽右栏调宽
    const resizer = document.getElementById('wb-resizer-right');
    resizer.dispatchEvent(new MouseEvent('mousedown', { clientX: 600, bubbles: true }));
    // 向左拖 100px => 420 + 100 = 520px
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 500 }));
    expect(right.style.width).toBe('520px');
    // 超出上限夹紧到 720px
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 100 }));
    expect(right.style.width).toBe('720px');
    // 超出下限夹紧到 280px
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 1000 }));
    expect(right.style.width).toBe('280px');
    window.dispatchEvent(new MouseEvent('mouseup'));

    // Tab 切换
    const changesTab = document.querySelector('.wb-tab-btn[data-tab="changes"]');
    changesTab.click();
    expect(document.getElementById('wb-pane-files').hidden).toBe(true);
    expect(document.getElementById('wb-pane-changes').hidden).toBe(false);
    expect(document.getElementById('wb-pane-trace').hidden).toBe(true);

    const traceTab = document.querySelector('.wb-tab-btn[data-tab="trace"]');
    traceTab.click();
    expect(document.getElementById('wb-pane-trace').hidden).toBe(false);
  });
});

describe('工作区初始化、文件浏览器与一键 @ 引用', () => {
  it('applyWorkbenchInit 更新工作区名称/路径并自动请求根目录与 Git 状态', () => {
    const { ctx, posted } = makeCtx();
    const panels = createWorkbenchPanels(ctx);

    panels.applyWorkbenchInit({
      workspaceName: 'codehelm',
      workspaceRoot: 'D:\\repo\\codehelm',
    });

    expect(document.getElementById('wb-workspace-name').textContent).toBe('codehelm');
    expect(document.getElementById('wb-workspace-path').textContent).toBe('D:\\repo\\codehelm');
    expect(posted).toEqual([{ kind: 'web.fs.list', dir: '' }, { kind: 'web.git.status' }]);
  });

  it('文件树支持目录懒加载展开/折叠、点击文件读取与根目录刷新', () => {
    const { ctx, posted } = makeCtx();
    const panels = createWorkbenchPanels(ctx);

    panels.handleWorkbenchEvent('web.fs.listed', {
      dir: '',
      entries: [
        { name: 'src', path: 'src', kind: 'dir' },
        { name: 'README.md', path: 'README.md', kind: 'file' },
      ],
    });

    const dirBtn = document.querySelector('.wb-tree-dir[data-path="src"]');
    expect(dirBtn).not.toBeNull();
    dirBtn.click();
    expect(posted).toContainEqual({ kind: 'web.fs.list', dir: 'src' });

    // 后端返回子目录内容后自动渲染子节点
    panels.handleWorkbenchEvent('web.fs.listed', {
      dir: 'src',
      entries: [{ name: 'index.ts', path: 'src/index.ts', kind: 'file' }],
    });

    const childFile = document.querySelector('.wb-tree-file[data-path="src/index.ts"]');
    expect(childFile).not.toBeNull();
    childFile.click();
    expect(posted).toContainEqual({ kind: 'web.fs.read', path: 'src/index.ts' });

    // 再次点击目录应折叠且不重复请求
    const countBefore = posted.length;
    document.querySelector('.wb-tree-dir[data-path="src"]').click();
    expect(document.querySelector('.wb-tree-file[data-path="src/index.ts"]')).toBeNull();
    expect(posted.length).toBe(countBefore);

    // 刷新按钮重新请求根目录
    document.getElementById('wb-btn-fs-refresh').click();
    expect(posted[posted.length - 1]).toEqual({ kind: 'web.fs.list', dir: '' });
  });

  it('文件预览支持文本截断/图片预览，且一键 @ 引用去重写入 stagedMentions 并聚焦输入框', () => {
    const { ctx } = makeCtx();
    const panels = createWorkbenchPanels(ctx);
    const inputEl = document.getElementById('input');
    const focusSpy = vi.spyOn(inputEl, 'focus');

    panels.handleWorkbenchEvent('web.fs.content', {
      path: 'src/app.ts',
      content: 'export const x = 1;',
      truncated: true,
    });

    expect(document.getElementById('wb-file-preview').hidden).toBe(false);
    expect(document.getElementById('wb-file-preview-title').textContent).toBe('src/app.ts');
    expect(document.getElementById('wb-file-preview-body').textContent).toContain(
      'export const x = 1;',
    );
    expect(document.getElementById('wb-file-preview-body').textContent).toContain('截断');

    const btnMention = document.getElementById('wb-btn-mention-file');
    btnMention.click();
    btnMention.click(); // 重复点击应去重

    expect(ctx.state.stagedMentions).toHaveLength(1);
    expect(ctx.state.stagedMentions[0]).toMatchObject({
      kind: 'file',
      label: 'app.ts',
      detail: 'src/app.ts',
      path: 'src/app.ts',
    });
    expect(document.getElementById('mention-staging').hidden).toBe(false);
    expect(document.getElementById('mention-staging').textContent).toContain('app.ts');
    expect(focusSpy).toHaveBeenCalled();

    // 图片预览分支
    panels.handleWorkbenchEvent('web.fs.content', {
      path: 'assets/logo.png',
      content: 'AAAA',
      isImage: true,
      mimeType: 'image/png',
    });
    const img = document.querySelector('#wb-file-preview-body img');
    expect(img).not.toBeNull();
    expect(img.getAttribute('src')).toBe('data:image/png;base64,AAAA');
  });
});

describe('Git 状态/Diff 与内联补丁审阅', () => {
  it('renderGitStatus 更新分支徽标与变更列表，点击文件发送 web.git.diff', () => {
    const { ctx, posted } = makeCtx();
    const panels = createWorkbenchPanels(ctx);

    panels.handleWorkbenchEvent('web.git.status', {
      available: true,
      branch: 'feat/v1.5-spec005-web-harness',
      files: [
        { status: ' M', path: 'src/index.ts' },
        { status: '??', path: 'web/workbench.js' },
        { status: 'D ', path: 'old.txt' },
      ],
    });

    const branchEl = document.getElementById('wb-git-branch');
    expect(branchEl.hidden).toBe(false);
    expect(branchEl.textContent).toBe('feat/v1.5-spec005-web-harness');

    const items = document.querySelectorAll('.wb-git-file-item');
    expect(items).toHaveLength(3);
    expect(items[0].querySelector('.wb-git-status-badge').textContent).toBe('M');
    expect(items[1].querySelector('.wb-git-status-badge').textContent).toBe('?');
    expect(items[2].querySelector('.wb-git-status-badge').textContent).toBe('D');

    items[0].click();
    expect(posted).toContainEqual({ kind: 'web.git.diff', path: 'src/index.ts' });
  });

  it('renderGitDiff 支持 oldContent/newContent 与 unified diff 两种渲染模式', () => {
    const { ctx } = makeCtx();
    const panels = createWorkbenchPanels(ctx);

    panels.handleWorkbenchEvent('web.git.diff', {
      path: 'src/a.ts',
      oldContent: 'const a = 1;\nconst b = 2;',
      newContent: 'const a = 1;\nconst b = 3;',
    });
    expect(document.getElementById('wb-inline-diff-stats').textContent).toContain('+1');
    expect(document.getElementById('wb-inline-diff-stats').textContent).toContain('-1');
    expect(document.querySelectorAll('#wb-inline-diff-body .web-diff-row-add')).toHaveLength(1);
    expect(document.querySelectorAll('#wb-inline-diff-body .web-diff-row-del')).toHaveLength(1);

    // unified diff 回落模式
    panels.handleWorkbenchEvent('web.git.diff', {
      path: 'src/b.ts',
      diff: '@@ -1,2 +1,2 @@\n-oldLine\n+newLine\n ctxLine',
    });
    expect(document.querySelectorAll('#wb-inline-diff-body .web-diff-row-hunk')).toHaveLength(1);
    expect(document.querySelectorAll('#wb-inline-diff-body .web-diff-row-add')).toHaveLength(1);
    expect(document.querySelectorAll('#wb-inline-diff-body .web-diff-row-del')).toHaveLength(1);
  });

  it('openInlinePatchDiff 自动展开右栏并切到 changes Tab，支持应用与拒绝补丁', () => {
    const { ctx, posted } = makeCtx();
    const panels = createWorkbenchPanels(ctx);

    // 先折叠右栏并停在 files Tab
    panels.setRightCollapsed(true);
    panels.activateTab('files');

    const handled = panels.openInlinePatchDiff({
      patchId: 'patch_1',
      path: 'src/demo.ts',
      oldContent: 'hello',
      newContent: 'hello world',
    });
    expect(handled).toBe(true);
    expect(document.getElementById('wb-sidebar-right').classList.contains('collapsed')).toBe(false);
    expect(document.getElementById('wb-pane-changes').hidden).toBe(false);

    const acceptBtn = document.querySelector('#wb-inline-diff-actions .wb-patch-accept');
    const rejectBtn = document.querySelector('#wb-inline-diff-actions .wb-patch-reject');
    expect(acceptBtn.textContent).toBe('应用此补丁');
    expect(rejectBtn.textContent).toBe('拒绝此补丁');

    acceptBtn.click();
    expect(posted).toContainEqual({ kind: 'patch.accept', patchId: 'patch_1' });
    expect(acceptBtn.disabled).toBe(true);
    expect(rejectBtn.disabled).toBe(true);

    // 再次打开另一补丁并点击拒绝
    panels.openInlinePatchDiff({
      patchId: 'patch_2',
      path: 'src/demo2.ts',
      oldContent: 'a',
      newContent: 'b',
    });
    document.querySelector('#wb-inline-diff-actions .wb-patch-reject').click();
    expect(posted).toContainEqual({ kind: 'patch.reject', patchId: 'patch_2' });
  });

  it('右栏容器不存在时 openInlinePatchDiff 返回 false 以便回落弹窗', () => {
    document.body.innerHTML = '<div></div>';
    const { ctx } = makeCtx();
    const panels = createWorkbenchPanels(ctx);

    expect(
      panels.openInlinePatchDiff({
        patchId: 'patch_fallback',
        path: 'a.ts',
        oldContent: '1',
        newContent: '2',
      }),
    ).toBe(false);
  });
});

describe('成本 & 迹线看板', () => {
  it('renderCostCards 正确聚合 trajectoryRecords（精确/估算 Token、缓存命中率、调用次数、工具成功率）', () => {
    const { ctx } = makeCtx({
      trajectoryRecords: [
        {
          step: 1,
          kind: 'model',
          tokens: { prompt: 2000, completion: 500, total: 2500, cached: 1000, estimated: false },
        },
        { step: 2, kind: 'tool', ok: true, durationMs: 120 },
        { step: 3, kind: 'tool', ok: false, durationMs: 280 },
      ],
    });
    const panels = createWorkbenchPanels(ctx);
    panels.renderCostCards();

    const cards = document.querySelectorAll('#wb-cost-cards .wb-cost-card');
    expect(cards).toHaveLength(4);
    expect(cards[0].querySelector('.wb-cost-value').textContent).toBe('2.5k');
    expect(cards[0].querySelector('.wb-cost-sub').textContent).toContain('精确计数');
    expect(cards[1].querySelector('.wb-cost-value').textContent).toBe('50%');
    expect(cards[2].querySelector('.wb-cost-value').textContent).toBe('1 次');
    expect(cards[3].querySelector('.wb-cost-value').textContent).toBe('50%');
    expect(cards[3].querySelector('.wb-cost-sub').textContent).toContain('200ms');
  });

  it('支持后端推送 web.trajectory.summary 并对估算 Token 显示 ≈ 前缀', () => {
    const { ctx } = makeCtx();
    const panels = createWorkbenchPanels(ctx);

    const handled = panels.handleWorkbenchEvent('web.trajectory.summary', {
      summary: {
        calls: 3,
        prompt: 1200,
        completion: 300,
        total: 1500,
        cached: 0,
        estimated: true,
        tools: { calls: 4, failures: 0, avgMs: 1500 },
      },
    });
    expect(handled).toBe(true);

    const tokenCard = document.querySelector('#wb-cost-cards .wb-cost-card[data-metric="tokens"]');
    expect(tokenCard.querySelector('.wb-cost-value').textContent).toBe('≈1.5k');
    expect(tokenCard.querySelector('.wb-cost-sub').textContent).toContain('本地估算');

    const toolCard = document.querySelector('#wb-cost-cards .wb-cost-card[data-metric="tools"]');
    expect(toolCard.querySelector('.wb-cost-value').textContent).toBe('100%');
    expect(toolCard.querySelector('.wb-cost-sub').textContent).toContain('1.5s');

    expect(panels.handleWorkbenchEvent('web.unknown', {})).toBe(false);
  });

  it('将紧凑成本指标同步渲染到 #wb-inline-metrics，点击后展开右栏并切到 trace Tab', () => {
    const { ctx } = makeCtx();
    const panels = createWorkbenchPanels(ctx);
    panels.setRightCollapsed(true);

    panels.handleWorkbenchEvent('web.trajectory.summary', {
      summary: {
        calls: 2,
        prompt: 1000,
        completion: 200,
        total: 1200,
        cached: 600,
        estimated: false,
        tools: { calls: 2, failures: 0, avgMs: 80 },
      },
    });

    const inlineBtn = document.getElementById('wb-inline-metrics');
    expect(inlineBtn.textContent).toContain('1.2k');
    expect(inlineBtn.textContent).toContain('60%');

    inlineBtn.click();
    expect(document.getElementById('wb-sidebar-right').classList.contains('collapsed')).toBe(false);
    expect(panels.getActiveTab()).toBe('trace');
  });

  it('点击添加工作区按钮打开浮层、支持浏览/手动切换并响应 web.workspace.changed', () => {
    const { ctx, posted } = makeCtx();
    const panels = createWorkbenchPanels(ctx);

    panels.applyWorkbenchInit({
      workspaceRoot: '/proj/alpha',
      workspaceName: 'alpha',
      workspaces: [{ path: '/proj/alpha', name: 'alpha', lastUsedAt: 1 }],
    });

    document.getElementById('btn-add-workspace').click();
    const popover = document.getElementById('workspace-popover');
    expect(popover.hidden).toBe(false);

    document.getElementById('wb-btn-workspace-browse').click();
    expect(posted).toContainEqual({ kind: 'web.workspace.pick' });

    const inp = /** @type {HTMLInputElement} */ (document.getElementById('wb-workspace-input'));
    inp.value = '/proj/beta';
    document.getElementById('wb-btn-workspace-confirm').click();
    expect(posted).toContainEqual({ kind: 'web.workspace.select', path: '/proj/beta' });

    const handled = panels.handleWorkbenchEvent('web.workspace.changed', {
      workspaceRoot: '/proj/beta',
      workspaceName: 'beta',
      workspaces: [
        { path: '/proj/beta', name: 'beta', lastUsedAt: 2 },
        { path: '/proj/alpha', name: 'alpha', lastUsedAt: 1 },
      ],
    });
    expect(handled).toBe(true);
    expect(popover.hidden).toBe(true);
    expect(document.getElementById('wb-workspace-name').textContent).toBe('beta');
    expect(document.getElementById('wb-workspace-path').textContent).toBe('/proj/beta');
  });
});

describe('任务进度清单条（#wb-todo-bar）与子代理状态', () => {
  it('renderTodoBar 正确渲染进度计数、当前进行中任务与各状态项', () => {
    renderTodoBar([
      { id: '1', content: '调研现有协议', status: 'completed' },
      { id: '2', content: '实现任务清单条', status: 'in_progress' },
      { id: '3', content: '补充单元测试', status: 'pending' },
      { id: '4', content: '废弃方案', status: 'cancelled' },
    ]);

    const bar = document.getElementById('wb-todo-bar');
    expect(bar.hidden).toBe(false);
    expect(document.getElementById('wb-todo-progress').textContent).toBe('任务进度 1/4');
    expect(document.getElementById('wb-todo-current').textContent).toBe('实现任务清单条');

    const items = document.querySelectorAll('#wb-todo-list .wb-todo-item');
    expect(items).toHaveLength(4);
    expect(items[0].getAttribute('data-status')).toBe('completed');
    expect(items[1].getAttribute('data-status')).toBe('in_progress');
    expect(items[2].getAttribute('data-status')).toBe('pending');
    expect(items[3].getAttribute('data-status')).toBe('cancelled');
  });

  it('响应 todo.updated 支持展开/收起，且收到空清单时自动隐藏并复位折叠态', () => {
    const { ctx } = makeCtx();
    const panels = createWorkbenchPanels(ctx);

    const handled = panels.handleWorkbenchEvent('todo.updated', {
      sessionId: 's1',
      todos: [
        { id: 't1', content: '检查协议定义', status: 'completed' },
        { id: 't2', content: '更新前端样式', status: 'in_progress' },
      ],
    });
    expect(handled).toBe(true);

    const bar = document.getElementById('wb-todo-bar');
    const list = document.getElementById('wb-todo-list');
    const toggleBtn = document.getElementById('wb-todo-toggle');

    expect(bar.hidden).toBe(false);
    expect(list.hidden).toBe(true);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');

    // 点击展开
    toggleBtn.click();
    expect(list.hidden).toBe(false);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(toggleBtn.textContent).toBe('收起');

    // 再次点击收起
    toggleBtn.click();
    expect(list.hidden).toBe(true);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(toggleBtn.textContent).toBe('展开');

    // 展开状态下清空任务，自动隐藏并复位折叠
    toggleBtn.click();
    expect(list.hidden).toBe(false);

    const cleared = panels.handleWorkbenchEvent('todo.updated', {
      sessionId: 's1',
      todos: [],
    });
    expect(cleared).toBe(true);
    expect(bar.hidden).toBe(true);
    expect(list.hidden).toBe(true);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelectorAll('#wb-todo-list .wb-todo-item')).toHaveLength(0);
  });

  it('响应 subagent.started / subagent.ended 更新轻量状态提示', () => {
    const { ctx } = makeCtx();
    const panels = createWorkbenchPanels(ctx);

    const started = panels.handleWorkbenchEvent('subagent.started', {
      sessionId: 's1',
      subagentId: 'sa-1',
      task: '检索上下文压缩实现',
      focusPath: 'src/daemon',
    });
    expect(started).toBe(true);

    const badge = document.getElementById('wb-todo-subagent');
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toContain('子代理');
    expect(badge.textContent).toContain('检索上下文压缩实现');

    const ended = panels.handleWorkbenchEvent('subagent.ended', {
      sessionId: 's1',
      subagentId: 'sa-1',
      ok: true,
      rounds: 2,
      toolCalls: 4,
      durationMs: 1200,
    });
    expect(ended).toBe(true);
    expect(badge.hidden).toBe(true);
  });
});

describe('Tab 4：终端 & 服务（受控工程终端、服务槽与轨迹导出）', () => {
  it('切到 ops Tab 时自动请求 web.services.status 并显示面板', () => {
    const { ctx, posted } = makeCtx();
    const panels = createWorkbenchPanels(ctx);

    const opsTab = document.querySelector('.wb-tab-btn[data-tab="ops"]');
    opsTab.click();

    expect(panels.getActiveTab()).toBe('ops');
    expect(document.getElementById('wb-pane-ops').hidden).toBe(false);
    expect(document.getElementById('wb-pane-files').hidden).toBe(true);
    expect(posted).toContainEqual({ kind: 'web.services.status' });
  });

  it('聚合 bash_execute / verify_checks 流式输出块，忽略只读工具并支持清空', () => {
    const { ctx } = makeCtx();
    const panels = createWorkbenchPanels(ctx);

    // 非终端工具被忽略
    expect(panels.handleWorkbenchEvent('tool.started', { tool: 'read_file', callId: 'c0' })).toBe(
      false,
    );

    // bash_execute 流式聚合
    expect(
      panels.handleWorkbenchEvent('tool.started', {
        tool: 'bash_execute',
        callId: 'c1',
        input: { command: 'npm test' },
      }),
    ).toBe(true);
    expect(
      panels.handleWorkbenchEvent('tool.output.delta', {
        tool: 'bash_execute',
        callId: 'c1',
        delta: 'PASS src/a.test.ts\n',
      }),
    ).toBe(true);
    expect(
      panels.handleWorkbenchEvent('tool.output.delta', {
        tool: 'bash_execute',
        callId: 'c1',
        delta: 'PASS src/b.test.ts\n',
      }),
    ).toBe(true);
    expect(
      panels.handleWorkbenchEvent('tool.executed', {
        tool: 'bash_execute',
        callId: 'c1',
        ok: true,
        durationMs: 420,
      }),
    ).toBe(true);

    const logEl = document.getElementById('wb-terminal-log');
    const entries = logEl.querySelectorAll('.wb-term-entry');
    expect(entries).toHaveLength(1);
    expect(entries[0].querySelector('.wb-term-cmd').textContent).toBe('npm test');
    expect(entries[0].querySelector('.wb-term-body').textContent).toBe(
      'PASS src/a.test.ts\nPASS src/b.test.ts\n',
    );
    expect(entries[0].querySelector('.wb-term-badge').textContent).toBe('通过');
    expect(entries[0].querySelector('.wb-term-dur').textContent).toBe('420ms');

    // 点击清空复位终端
    document.getElementById('wb-btn-term-clear').click();
    expect(logEl.querySelectorAll('.wb-term-entry')).toHaveLength(0);
    expect(logEl.querySelector('.wb-pane-empty')).not.toBeNull();
  });

  it('点击运行校验发送 web.verify.run，收到 web.verify.result 渲染各项结果并恢复按钮', () => {
    const { ctx, posted } = makeCtx();
    const panels = createWorkbenchPanels(ctx);

    const btnVerify = /** @type {HTMLButtonElement} */ (
      document.getElementById('wb-btn-verify-run')
    );
    btnVerify.click();
    expect(btnVerify.disabled).toBe(true);
    expect(posted).toContainEqual({ kind: 'web.verify.run' });

    const handled = panels.handleWorkbenchEvent('web.verify.result', {
      ok: false,
      digest: '1 passed, 1 failed',
      results: [
        {
          name: 'typecheck',
          command: 'npm run typecheck',
          ok: true,
          output: '0 errors',
          durationMs: 850,
        },
        {
          name: 'danger',
          command: 'rm -rf tmp',
          ok: false,
          output: '非安全只读/验证命令，已拒绝在工作台一键直跑',
          durationMs: 0,
        },
      ],
    });
    expect(handled).toBe(true);
    expect(btnVerify.disabled).toBe(false);

    const entries = document.querySelectorAll('#wb-terminal-log .wb-term-entry');
    expect(entries).toHaveLength(2);
    expect(entries[0].dataset.status).toBe('ok');
    expect(entries[1].dataset.status).toBe('fail');
    expect(entries[1].textContent).toContain('非安全只读/验证命令');
  });

  it('渲染 web.services.status 扩展槽、校验项、沙箱状态与警告，并支持导出轨迹', () => {
    const { ctx, posted } = makeCtx({ currentSessionId: 'sess-42' });
    const panels = createWorkbenchPanels(ctx);

    const handled = panels.handleWorkbenchEvent('web.services.status', {
      workspaceRoot: 'D:\\repo\\demo',
      harnessConfigSource: 'D:\\repo\\demo\\.codehelm\\harness.json',
      harnessWarnings: ['protectedPaths 包含空项'],
      verifyCommands: [{ name: 'test', command: 'npm test', source: 'package.json' }],
      sandboxMode: 'seatbelt',
      sandboxWarnings: [],
      worktreeSupported: true,
      agent: 'deepseek',
      model: 'deepseek-chat',
      slots: [
        { name: 'tools', label: '内置工具与校验槽', status: 'ready', count: 11 },
        { name: 'verify', label: '工程校验槽', status: 'ready', count: 1 },
      ],
    });
    expect(handled).toBe(true);

    const listEl = document.getElementById('wb-services-list');
    expect(listEl.textContent).toContain('seatbelt');
    expect(listEl.textContent).toContain('支持');
    expect(listEl.textContent).toContain('内置工具与校验槽');
    expect(listEl.textContent).toContain('npm test');
    expect(listEl.textContent).toContain('protectedPaths 包含空项');
    expect(listEl.querySelectorAll('.wb-svc-slot')).toHaveLength(2);

    // 导出按钮发送 web.trace.export
    document.getElementById('wb-btn-export-md').click();
    document.getElementById('wb-btn-export-json').click();
    expect(posted).toContainEqual({
      kind: 'web.trace.export',
      format: 'markdown',
      sessionId: 'sess-42',
    });
    expect(posted).toContainEqual({
      kind: 'web.trace.export',
      format: 'json',
      sessionId: 'sess-42',
    });

    // 收到 web.trace.exported 触发 Blob 下载
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-trace');
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    expect(
      panels.handleWorkbenchEvent('web.trace.exported', {
        format: 'json',
        filename: 'trace-sess-42.json',
        content: '{"records":[]}',
      }),
    ).toBe(true);
    expect(createUrl).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeUrl).toHaveBeenCalledWith('blob:mock-trace');

    createUrl.mockRestore();
    revokeUrl.mockRestore();
    clickSpy.mockRestore();
  });

  it('renderServicesStatus 清晰展示 declarativeHooks 已加载摘要、注册名与告警，以及未配置态', () => {
    const { ctx } = makeCtx();
    const panels = createWorkbenchPanels(ctx);

    panels.renderServicesStatus({
      sandboxMode: 'none',
      worktreeSupported: false,
      registeredHooks: ['after-check'],
      declarativeHooks: {
        source: '.codehelm/hooks.json',
        count: 1,
        warnings: ['已拦截危险钩子命令 rm -rf'],
      },
      slots: [],
      verifyCommands: [],
    });

    const listEl = document.getElementById('wb-services-list');
    expect(listEl.textContent).toContain('.codehelm/hooks.json');
    expect(listEl.textContent).toContain('已加载 1 条');
    expect(listEl.textContent).toContain('after-check');
    expect(listEl.textContent).toContain('已拦截危险钩子命令 rm -rf');
    expect(listEl.querySelector('.wb-svc-hooks-summary .wb-svc-dot.degraded')).not.toBeNull();
    expect(listEl.querySelector('.wb-svc-hooks-warn')).not.toBeNull();

    // 未配置声明式钩子时展示清晰空态提示
    panels.renderServicesStatus({
      sandboxMode: 'none',
      worktreeSupported: false,
      registeredHooks: [],
      declarativeHooks: {
        source: null,
        count: 0,
        warnings: [],
      },
      slots: [],
      verifyCommands: [],
    });
    expect(listEl.textContent).toContain('未配置 .codehelm/hooks.json');
    expect(listEl.querySelector('.wb-svc-hooks-summary .wb-svc-dot.idle')).not.toBeNull();
    expect(listEl.querySelector('.wb-svc-hooks-warn')).toBeNull();
  });
});

describe('左栏活跃并发会话管理区（Spec 008）', () => {
  it('renderActiveSessions 渲染状态圆点、缺省标题、WT 徽标、pendingCount 徽标并支持切换与关闭', () => {
    const { ctx, posted } = makeCtx({ worktreeModeEnabled: true });
    const panels = createWorkbenchPanels(ctx);

    panels.renderActiveSessions({
      currentSessionId: 'sess-a',
      sessions: [
        {
          sessionId: 'sess-a',
          title: '修复鉴权回归',
          status: 'running',
          worktree: { branch: 'codehelm/wt-a' },
          pendingCount: 0,
        },
        {
          sessionId: 'sess-b',
          title: '',
          status: 'pending_patch',
          worktree: null,
          pendingCount: 2,
        },
        {
          sessionId: 'sess-c',
          title: '已完成任务',
          status: 'completed',
          worktree: null,
          pendingCount: 0,
        },
      ],
    });

    expect(document.getElementById('wb-active-sessions-count').textContent).toBe('3');
    const items = document.querySelectorAll('#wb-active-sessions .wb-session-item');
    expect(items).toHaveLength(3);

    // 会话 A：当前高亮 + running 状态圆点 + WT 徽标 + 无 pending 徽标
    expect(items[0].classList.contains('active')).toBe(true);
    expect(items[0].querySelector('.wb-session-dot').getAttribute('data-status')).toBe('running');
    expect(items[0].querySelector('.wb-session-title').textContent).toBe('修复鉴权回归');
    expect(items[0].querySelector('.wb-session-wt').textContent).toBe('WT');
    expect(items[0].querySelector('.wb-session-pending')).toBeNull();

    // 会话 B：缺省显示「新会话」+ pending_patch 状态圆点 + pendingCount 徽标
    expect(items[1].classList.contains('active')).toBe(false);
    expect(items[1].querySelector('.wb-session-dot').getAttribute('data-status')).toBe(
      'pending_patch',
    );
    expect(items[1].querySelector('.wb-session-title').textContent).toBe('新会话');
    expect(items[1].querySelector('.wb-session-wt')).toBeNull();
    const pendingBadge = items[1].querySelector('.wb-session-pending');
    expect(pendingBadge).not.toBeNull();
    expect(pendingBadge.textContent).toBe('2');
    expect(pendingBadge.getAttribute('title')).toBe('待审批或补丁确认');

    // 会话 C：completed 状态圆点
    expect(items[2].querySelector('.wb-session-dot').getAttribute('data-status')).toBe('completed');

    // 点击当前会话不重复发送切换请求
    /** @type {HTMLElement} */ (items[0]).click();
    expect(posted).toEqual([]);

    // 点击非当前会话发送 web.sessions.switch
    /** @type {HTMLElement} */ (items[1]).click();
    expect(posted).toEqual([{ kind: 'web.sessions.switch', sessionId: 'sess-b' }]);

    // 点击关闭按钮阻止冒泡，仅发送 web.sessions.close（不触发 switch）
    posted.length = 0;
    /** @type {HTMLButtonElement} */ (items[2].querySelector('.wb-session-close')).click();
    expect(posted).toEqual([{ kind: 'web.sessions.close', sessionId: 'sess-c' }]);

    // 点击「+ 并行」发送 web.sessions.create（透传 worktreeModeEnabled）
    posted.length = 0;
    document.getElementById('wb-btn-new-concurrent').click();
    expect(posted).toEqual([{ kind: 'web.sessions.create', worktree: true }]);
  });

  it('applyWorkbenchInit 与 web.sessions.updated 事件自动同步活跃会话列表', () => {
    const { ctx } = makeCtx();
    const panels = createWorkbenchPanels(ctx);

    panels.applyWorkbenchInit({
      sessionId: 'sess-init',
      workspaceName: 'codehelm',
      workspaceRoot: 'D:\\repo\\codehelm',
      sessions: [{ sessionId: 'sess-init', title: '初始会话', status: 'idle', pendingCount: 0 }],
    });
    expect(document.getElementById('wb-active-sessions-count').textContent).toBe('1');
    expect(
      document
        .querySelector('#wb-active-sessions .wb-session-item.active')
        .getAttribute('data-session-id'),
    ).toBe('sess-init');

    const handled = panels.handleWorkbenchEvent('web.sessions.updated', {
      currentSessionId: 'sess-2',
      sessions: [
        { sessionId: 'sess-2', title: '并行会话 B', status: 'error', pendingCount: 0 },
        { sessionId: 'sess-init', title: '初始会话', status: 'idle', pendingCount: 0 },
      ],
    });
    expect(handled).toBe(true);
    expect(document.getElementById('wb-active-sessions-count').textContent).toBe('2');
    const activeItem = document.querySelector('#wb-active-sessions .wb-session-item.active');
    expect(activeItem.getAttribute('data-session-id')).toBe('sess-2');
    expect(activeItem.querySelector('.wb-session-dot').getAttribute('data-status')).toBe('error');

    // 点击「重载钩子」发送 web.hooks.reload
    const { ctx: reloadCtx, posted: reloadPosted } = makeCtx();
    createWorkbenchPanels(reloadCtx);
    document.getElementById('wb-btn-hooks-reload').click();
    expect(reloadPosted).toContainEqual({ kind: 'web.hooks.reload' });
  });
});
