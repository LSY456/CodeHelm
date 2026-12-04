/**
 * CodeHelm 独立 Web 三栏工程工作台主入口（Spec 005，vanilla JS，零外部依赖）。
 *
 * 经 esbuild 打包到 `out/web/workbench.js`：
 *  1. 复用 `createPanel` 及全部 `src/webview/*.js` 核心模块（零拷贝、零分叉）；
 *  2. 额外装配 `createWorkbenchPanels(ctx)` 驱动左/右三栏、文件树、Git Diff、成本看板与深浅主题；
 *  3. 覆写 `api.openWebDiff`：优先走右栏内联补丁审阅 `openInlinePatchDiff(patch)`，无右栏节点时回落弹窗；
 *  4. 通过 `ctx.transport.subscribe(...)` 额外监听 `init`、`session.ended`、`trajectory.record` 与 `web.*` 事件，
 *     不改动共享的 `src/webview/events.js`。
 */
/* global document, setTimeout */
import { createPanel } from '../src/webview/panelCore.js';
import { createStatusBar } from '../src/webview/statusBar.js';
import { createMessages } from '../src/webview/messages.js';
import { createCards } from '../src/webview/cards.js';
import { createHistory } from '../src/webview/history.js';
import { createComposer } from '../src/webview/composer.js';
import { createEvents } from '../src/webview/events.js';
import { createWebDiff } from '../src/webview/webDiff.js';
import { createWorkbenchPanels } from '../src/webview/workbenchPanels.js';

(function () {
  'use strict';

  const ctx = createPanel();
  const api = /** @type {Record<string, any>} */ (ctx.api);

  // 装配既有全部特性模块（与 media/webview.js 保持同一装配契约）
  Object.assign(api, createStatusBar(ctx));
  Object.assign(api, createMessages(ctx));
  Object.assign(api, createCards(ctx));
  Object.assign(api, createHistory(ctx));
  Object.assign(api, createComposer(ctx));
  Object.assign(api, createEvents(ctx));
  Object.assign(api, createWebDiff(ctx));

  // 装配独立 Web 三栏工作台右栏与壳层控制器
  const wbPanels = createWorkbenchPanels(ctx);
  Object.assign(api, wbPanels);

  // 覆写 openWebDiff：优先走右栏内联审阅，仅当右栏容器不存在时回落弹窗
  const fallbackOpenWebDiff = api.openWebDiff;
  api.openWebDiff = (patch) => {
    if (wbPanels.openInlinePatchDiff(patch)) return;
    if (typeof fallbackOpenWebDiff === 'function') fallbackOpenWebDiff(patch);
  };

  const { vscode, dom } = ctx;
  const {
    inputEl,
    composerBox,
    btnMention,
    btnAttach,
    fileInput,
    btnSend,
    btnCancel,
    btnNew,
    btnHistory,
    historyPanel,
    btnHistoryClose,
    btnSettings,
    settingsPanel,
    btnSettingsClose,
    btnTrajectory,
    trajectoryBox,
    btnTrajectoryClose,
    btnStateAction,
    agentModeEl,
    balanceEl,
    usageEl,
    btnSettingsRestart,
    btnRefreshModels,
    settingsForm,
    inpApiKey,
    inpModel,
    inpBaseURL,
    inpProvider,
    inpPreset,
    inpMaxRounds,
    inpTemperature,
    settingsMsg,
    btnTrustClear,
    btnMemoryClear,
    btnModeMenu,
    modePopover,
    btnWorktreeMode,
    btnWorktreeDiff,
    btnWorktreeMerge,
    btnWorktreeDiscard,
    worktreeStrategyEl,
    btnPatchQueueToggle,
    suggestEl,
  } = dom;

  // -------------------------------------------------------------------------
  // 全局 DOM 接线（与 media/webview.js 保持完整交互一致）
  // -------------------------------------------------------------------------

  if (btnSend) btnSend.addEventListener('click', api.send);
  if (btnCancel) btnCancel.addEventListener('click', api.cancel);

  if (inputEl) {
    inputEl.addEventListener('paste', (e) => {
      const files = api.imageFilesFrom(e.clipboardData);
      if (files.length) void api.stageImageFiles(files);
    });
  }

  if (composerBox) {
    composerBox.addEventListener('dragover', (e) => {
      if (api.imageFilesFrom(e.dataTransfer).length === 0) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      composerBox.classList.add('drop-target');
    });
    composerBox.addEventListener('dragleave', () => composerBox.classList.remove('drop-target'));
    composerBox.addEventListener('drop', (e) => {
      const files = api.imageFilesFrom(e.dataTransfer);
      composerBox.classList.remove('drop-target');
      if (!files.length) return;
      e.preventDefault();
      void api.stageImageFiles(files);
    });
  }

  if (btnAttach && fileInput) {
    btnAttach.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const files = Array.from(fileInput.files || []);
      fileInput.value = '';
      if (files.length) void api.stageImageFiles(files);
    });
  }

  if (btnNew) {
    btnNew.addEventListener('click', () => {
      vscode.postMessage({ kind: 'session.new', worktree: !!ctx.state.worktreeModeEnabled });
    });
  }

  const btnRollback = document.getElementById('btn-rollback');
  if (btnRollback) {
    btnRollback.addEventListener('click', () => {
      vscode.postMessage({ kind: 'rollback.session', sessionId: ctx.state.currentSessionId });
    });
  }

  if (btnHistory && historyPanel) {
    btnHistory.addEventListener('click', () => {
      if (historyPanel.hidden) api.openSheet('history');
      else api.closeSheets();
    });
  }
  if (btnHistoryClose) btnHistoryClose.addEventListener('click', api.closeSheets);

  if (btnSettings && settingsPanel) {
    btnSettings.addEventListener('click', () => {
      if (settingsPanel.hidden) api.openSheet('settings');
      else api.closeSheets();
    });
  }
  if (btnSettingsClose) btnSettingsClose.addEventListener('click', api.closeSheets);

  if (btnTrajectory) {
    btnTrajectory.addEventListener('click', () => {
      if (document.getElementById('wb-pane-trace')) {
        wbPanels.setRightCollapsed(false);
        wbPanels.activateTab('trace');
        return;
      }
      if (trajectoryBox && trajectoryBox.hidden) api.openSheet('trajectory');
      else api.closeSheets();
    });
  }
  if (btnTrajectoryClose) btnTrajectoryClose.addEventListener('click', api.closeSheets);

  if (btnStateAction) {
    btnStateAction.addEventListener('click', () => {
      if (ctx.state.bannerAction === 'trust') vscode.postMessage({ kind: 'trust.manage' });
      else if (ctx.state.bannerAction === 'settings') api.openSheet('settings');
    });
  }

  if (btnMention) {
    btnMention.addEventListener('click', api.triggerMentionFromButton);
  }
  if (agentModeEl) {
    agentModeEl.addEventListener('click', (e) => {
      e.stopPropagation();
      api.toggleModelPopover();
    });
  }
  if (btnPatchQueueToggle) {
    btnPatchQueueToggle.addEventListener('click', api.togglePatchQueue);
  }

  document.addEventListener('click', (e) => {
    const target = /** @type {Node | null} */ (e.target);
    if (
      dom.modelPopover &&
      !dom.modelPopover.hidden &&
      !(
        target &&
        (dom.modelPopover.contains(target) || (agentModeEl && agentModeEl.contains(target)))
      )
    ) {
      api.closeModelPopover();
    }
    if (
      modePopover &&
      !modePopover.hidden &&
      !(target && (modePopover.contains(target) || (btnModeMenu && btnModeMenu.contains(target))))
    ) {
      api.closeModePopover();
    }
  });

  if (btnRefreshModels) {
    btnRefreshModels.addEventListener('click', api.probeCurrentModels);
  }
  if (inpBaseURL) inpBaseURL.addEventListener('input', api.syncPresetFromInputs);
  if (inpProvider) inpProvider.addEventListener('change', api.syncPresetFromInputs);

  if (balanceEl) {
    balanceEl.addEventListener('click', () => vscode.postMessage({ kind: 'balance.refresh' }));
  }
  if (usageEl) {
    usageEl.addEventListener('click', () => {
      if (document.getElementById('wb-pane-trace')) {
        wbPanels.setRightCollapsed(false);
        wbPanels.activateTab('trace');
      } else {
        api.openSheet('trajectory');
      }
    });
  }

  for (const backdrop of document.querySelectorAll('.sheet-backdrop')) {
    backdrop.addEventListener('click', () => {
      const sheet = backdrop.parentElement;
      if (sheet) sheet.hidden = true;
    });
  }

  if (btnSettingsRestart) {
    btnSettingsRestart.addEventListener('click', () => {
      btnSettingsRestart.disabled = true;
      if (settingsMsg) settingsMsg.textContent = '正在重启后台服务…';
      vscode.postMessage({ kind: 'daemon.restart' });
    });
  }

  if (settingsForm) {
    settingsForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const apiKey = inpApiKey ? inpApiKey.value.trim() : '';
      const model = inpModel ? inpModel.value.trim() : '';
      const baseURL = inpBaseURL ? inpBaseURL.value.trim() : '';
      const provider = (inpProvider ? inpProvider.value.trim() : '') || 'auto';
      const preset = inpPreset ? inpPreset.value.trim() : '';
      /** @param {unknown} raw */
      const numOrUndefined = (raw) => {
        const text = String(raw == null ? '' : raw).trim();
        if (!text) return undefined;
        const n = Number(text);
        return Number.isFinite(n) ? n : undefined;
      };
      const maxToolRounds = inpMaxRounds ? numOrUndefined(inpMaxRounds.value) : undefined;
      const temperature = inpTemperature ? numOrUndefined(inpTemperature.value) : undefined;

      vscode.postMessage({
        kind: 'settings.apply',
        settings: {
          ...(apiKey ? { apiKey } : {}),
          ...(model ? { model } : {}),
          baseURL,
          provider,
          preset,
          ...(maxToolRounds !== undefined ? { maxToolRounds } : {}),
          ...(temperature !== undefined ? { temperature } : {}),
        },
      });
      if (settingsMsg) settingsMsg.textContent = '保存中…';
    });
  }

  if (btnTrustClear) {
    btnTrustClear.addEventListener('click', () => {
      vscode.postMessage({ kind: 'trust.clear' });
      api.renderTrust([]);
    });
  }
  if (btnMemoryClear) {
    btnMemoryClear.addEventListener('click', () => {
      vscode.postMessage({ kind: 'memory.clear' });
      api.renderMemory([]);
    });
  }

  if (inputEl) {
    inputEl.addEventListener('input', api.handleComposerInput);
    inputEl.addEventListener('keydown', (e) => {
      if (api.handleSlashKeydown && api.handleSlashKeydown(e)) return;
      if (api.handleMentionKeydown(e)) return;
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        api.send();
      }
    });
    inputEl.addEventListener('blur', () => {
      setTimeout(() => {
        api.closeMentionMenu();
        if (api.closeSlashMenu) api.closeSlashMenu();
      }, 120);
    });
  }

  if (btnModeMenu) {
    btnModeMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      api.toggleModePopover();
    });
  }
  if (modePopover) {
    modePopover.addEventListener('click', (e) => {
      const target = /** @type {HTMLElement | null} */ (e.target);
      const item = target
        ? /** @type {HTMLElement | null} */ (target.closest('.mode-popover-item[data-mode]'))
        : null;
      if (!item) return;
      api.setComposerMode(item.dataset.mode);
      api.closeModePopover();
      if (inputEl) inputEl.focus();
    });
  }
  api.setComposerMode('cautious');

  if (btnWorktreeMode) {
    btnWorktreeMode.addEventListener('click', () =>
      api.setWorktreeMode(!ctx.state.worktreeModeEnabled),
    );
    api.setWorktreeMode(false);
  }
  if (btnWorktreeDiff) {
    btnWorktreeDiff.addEventListener('click', () => vscode.postMessage({ kind: 'worktree.diff' }));
  }
  if (btnWorktreeMerge) {
    btnWorktreeMerge.addEventListener('click', () =>
      vscode.postMessage({
        kind: 'worktree.merge',
        strategy: worktreeStrategyEl && worktreeStrategyEl.value === 'merge' ? 'merge' : 'squash',
      }),
    );
  }
  if (btnWorktreeDiscard) {
    btnWorktreeDiscard.addEventListener('click', () =>
      vscode.postMessage({ kind: 'worktree.discard' }),
    );
  }

  // Esc：优先关闭浮层，其次停止正在进行的会话
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (api.isWebDiffOpen && api.isWebDiffOpen()) {
      api.closeWebDiff();
      return;
    }
    if (dom.slashMenu && !dom.slashMenu.hidden) {
      api.closeSlashMenu();
      return;
    }
    if (dom.mentionMenu && !dom.mentionMenu.hidden) {
      api.closeMentionMenu();
      return;
    }
    if (dom.modelPopover && !dom.modelPopover.hidden) {
      api.closeModelPopover();
      return;
    }
    if (modePopover && !modePopover.hidden) {
      api.closeModePopover();
      return;
    }
    if (
      (historyPanel && !historyPanel.hidden) ||
      (settingsPanel && !settingsPanel.hidden) ||
      (trajectoryBox && !trajectoryBox.hidden)
    ) {
      api.closeSheets();
      return;
    }
    if (ctx.state.running) api.cancel();
  });

  if (suggestEl) {
    suggestEl.addEventListener('click', (e) => {
      const node = /** @type {HTMLElement | null} */ (e.target);
      const item = node ? /** @type {HTMLElement | null} */ (node.closest('.suggest-item')) : null;
      if (!item || !inputEl) return;
      inputEl.value = item.dataset.prompt || '';
      api.autosizeInput();
      inputEl.focus();
    });
  }

  // -------------------------------------------------------------------------
  // 启动与工作台事件订阅（不修改 events.js）
  // -------------------------------------------------------------------------

  api.renderSuggestions('');
  if (inputEl) api.autosizeInput();

  // 先安装通用事件桥，再挂载工作台额外订阅（确保 trajectory.record 先入队 state.usageRecords 后再刷新成本卡）
  api.installEventBridge();

  if (ctx.transport && typeof ctx.transport.subscribe === 'function') {
    ctx.transport.subscribe((rawMsg) => {
      const msg = rawMsg || {};
      if (msg.kind === 'init') {
        wbPanels.applyWorkbenchInit(msg.state || {});
        return;
      }
      if (msg.kind === 'session.reset') {
        wbPanels.renderCostCards();
        wbPanels.renderTodoBar([]);
        return;
      }
      if (msg.kind !== 'event') return;

      const method = typeof msg.method === 'string' ? msg.method : '';
      if (method === 'session.ended') {
        vscode.postMessage({ kind: 'web.git.status' });
        wbPanels.renderCostCards();
      } else if (method === 'trajectory.record') {
        wbPanels.renderCostCards();
      } else if (
        method === 'settings.applied' &&
        msg.params &&
        msg.params.restartNeeded === false
      ) {
        if (settingsMsg) settingsMsg.textContent = '配置已保存并立即生效。';
        if (btnSettingsRestart) btnSettingsRestart.hidden = true;
      } else if (
        method.startsWith('web.') ||
        method === 'todo.updated' ||
        method === 'subagent.started' ||
        method === 'subagent.ended'
      ) {
        wbPanels.handleWorkbenchEvent(method, msg.params);
      }
    });
  }

  // 通知后端：工作台面板已就绪
  vscode.postMessage({ kind: 'ready' });
})();
