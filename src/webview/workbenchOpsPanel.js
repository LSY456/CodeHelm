/**
 * 独立 Web 工作台 Tab 3（成本 & 迹线指标卡）与
 * Tab 4（受控工程终端、运行时服务槽与轨迹导出）控制器。
 *
 * 零外部依赖，纯 ESM + JSDoc，严禁使用 `innerHTML`，满足 `tsconfig.web.json` 的 `checkJs` 检查。
 */
import { summarizeTrajectory, formatTokens } from '../usageSummary.ts';
import { basenameOf } from './workbenchFileTree.js';

const TERMINAL_TOOL_NAMES = new Set(['bash_execute', 'verify_checks']);
const MAX_TERMINAL_ENTRIES = 60;

/**
 * @typedef {{
 *   source?: string | null;
 *   count?: number;
 *   warnings?: string[];
 * }} DeclarativeHooksStatus
 *
 * @typedef {{
 *   byId: (id: string) => HTMLElement | null;
 *   post: (msg: Record<string, any>) => void;
 *   ctx: Record<string, any>;
 *   setRightCollapsed: (collapsed: boolean) => void;
 *   activateTab: (tabName: string) => void;
 * }} OpsPanelControllerDeps
 */

/**
 * 计算并格式化 Prompt 缓存命中率（百分比）。
 *
 * @param {number} prompt 总输入 token 数
 * @param {number} cached 命中缓存的 token 数
 * @returns {string}
 */
export function formatCacheHitRate(prompt, cached) {
  if (typeof prompt !== 'number' || !Number.isFinite(prompt) || prompt <= 0) {
    return '—';
  }
  if (typeof cached !== 'number' || !Number.isFinite(cached) || cached <= 0) {
    return '0%';
  }
  const ratio = Math.min(1, Math.max(0, cached / prompt));
  const pct = Math.round(ratio * 1000) / 10;
  return (Number.isInteger(pct) ? String(pct) : pct.toFixed(1)) + '%';
}

/**
 * 格式化耗时（毫秒 → `ms` / `s`）。
 *
 * @param {number | null | undefined} ms
 * @returns {string}
 */
function formatDurationMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * 创建成本/迹线看板与「终端 & 服务」面板控制器。
 *
 * @param {OpsPanelControllerDeps} deps
 */
export function createOpsPanelController({ byId, post, ctx, setRightCollapsed, activateTab }) {
  const safeCtx = ctx || {};

  /**
   * @type {Map<
   *   string,
   *   { entry: HTMLElement; body: HTMLElement; badge: HTMLElement; dur: HTMLElement; hasStreamed: boolean }
   * >}
   */
  const terminalBlocks = new Map();

  let terminalSeq = 0;
  let activeTerminalRunId = '';

  // -------------------------------------------------------------------------
  // Tab 3：成本 & 迹线看板（4 张紧凑指标卡）
  // -------------------------------------------------------------------------

  /**
   * 渲染 4 张紧凑指标卡：总 Token（区分 `≈` 估算与精确）、缓存命中率、模型调用次数、工具成功率与平均耗时。
   *
   * @param {import('../usageSummary.ts').UsageSummary | Record<string, any> | null | undefined} [summary]
   */
  function renderCostCards(summary) {
    const container = byId('wb-cost-cards');
    const inlineEl = byId('wb-inline-metrics');
    if (!container && !inlineEl) return;

    const records =
      safeCtx.state && Array.isArray(safeCtx.state.trajectoryRecords)
        ? safeCtx.state.trajectoryRecords
        : safeCtx.state && Array.isArray(safeCtx.state.usageRecords)
          ? safeCtx.state.usageRecords
          : [];
    const s = summary && typeof summary === 'object' ? summary : summarizeTrajectory(records);

    const calls = typeof s.calls === 'number' && Number.isFinite(s.calls) ? s.calls : 0;
    const prompt = typeof s.prompt === 'number' && Number.isFinite(s.prompt) ? s.prompt : 0;
    const completion =
      typeof s.completion === 'number' && Number.isFinite(s.completion) ? s.completion : 0;
    const total = typeof s.total === 'number' && Number.isFinite(s.total) ? s.total : 0;
    const cached = typeof s.cached === 'number' && Number.isFinite(s.cached) ? s.cached : 0;
    const estimated = Boolean(s.estimated);

    const toolCalls =
      s.tools && typeof s.tools.calls === 'number' && Number.isFinite(s.tools.calls)
        ? s.tools.calls
        : 0;
    const toolFailures =
      s.tools && typeof s.tools.failures === 'number' && Number.isFinite(s.tools.failures)
        ? s.tools.failures
        : 0;
    const toolSuccesses = Math.max(0, toolCalls - toolFailures);
    const toolAvgMs =
      s.tools && typeof s.tools.avgMs === 'number' && Number.isFinite(s.tools.avgMs)
        ? s.tools.avgMs
        : null;

    const tokenValue = total > 0 ? `${estimated ? '≈' : ''}${formatTokens(total)}` : '0';
    const tokenSub =
      total > 0
        ? `${estimated ? '本地估算' : '精确计数'} · 入 ${formatTokens(prompt)} / 出 ${formatTokens(completion)}`
        : '尚无 Token 消耗';

    const cacheValue = formatCacheHitRate(prompt, cached);
    const cacheSub = cached > 0 ? `命中 ${formatTokens(cached)} tok` : '暂无缓存命中';

    const callsValue = `${calls} 次`;
    const callsSub = calls > 0 ? '本场模型调用累计' : '尚未调用模型';

    const toolValue = toolCalls > 0 ? `${Math.round((toolSuccesses / toolCalls) * 100)}%` : '—';
    const toolSub =
      toolCalls > 0
        ? `${toolSuccesses}/${toolCalls} 成功 · 均耗 ${formatDurationMs(toolAvgMs)}`
        : '暂无工具调用';

    // 1. 聊天框下方状态行（#meta-bar）紧凑单行指标
    if (inlineEl) {
      inlineEl.textContent = '';
      inlineEl.title =
        `总 Token：${tokenValue}（${tokenSub}）\n缓存命中率：${cacheValue}（${cacheSub}）\n` +
        `模型调用：${callsValue} · 工具：${toolSub}\n点击展开右侧执行迹线`;

      /**
       * @param {string} metricKey
       * @param {string} label
       * @param {string} value
       * @param {boolean} [highlight]
       */
      const makeInlineItem = (metricKey, label, value, highlight) => {
        const item = document.createElement('span');
        item.className = `wb-inline-metric${highlight ? ' highlight' : ''}`;
        item.dataset.metric = metricKey;
        const lbl = document.createElement('span');
        lbl.className = 'wb-inline-metric-label';
        lbl.textContent = label;
        const val = document.createElement('span');
        val.className = 'wb-inline-metric-val mono';
        val.textContent = value;
        item.append(lbl, val);
        return item;
      };

      const fragInline = document.createDocumentFragment();
      fragInline.appendChild(makeInlineItem('tokens', 'Token', tokenValue));
      fragInline.appendChild(makeInlineItem('cache', '缓存命中', cacheValue, cached > 0));
      if (calls > 0) {
        fragInline.appendChild(makeInlineItem('calls', '调用', `${calls}`));
      }
      if (toolCalls > 0) {
        fragInline.appendChild(makeInlineItem('tools', '工具', `${toolSuccesses}/${toolCalls}`));
      }
      inlineEl.appendChild(fragInline);
    }

    // 2. 若 DOM 中存在传统指标卡容器（如测试夹具），保持兼容渲染
    if (!container) return;

    /** @type {Array<{ key: string, label: string, value: string, sub: string }>} */
    const cards = [
      { key: 'tokens', label: '总 Token', value: tokenValue, sub: tokenSub },
      { key: 'cache', label: '缓存命中率', value: cacheValue, sub: cacheSub },
      { key: 'calls', label: '模型调用', value: callsValue, sub: callsSub },
      { key: 'tools', label: '工具成功率', value: toolValue, sub: toolSub },
    ];

    container.textContent = '';
    const frag = document.createDocumentFragment();
    for (const c of cards) {
      const card = document.createElement('div');
      card.className = 'wb-cost-card';
      card.dataset.metric = c.key;

      const labelEl = document.createElement('div');
      labelEl.className = 'wb-cost-label';
      labelEl.textContent = c.label;

      const valEl = document.createElement('div');
      valEl.className = 'wb-cost-value';
      valEl.textContent = c.value;

      const subEl = document.createElement('div');
      subEl.className = 'wb-cost-sub muted';
      subEl.textContent = c.sub;

      card.append(labelEl, valEl, subEl);
      frag.appendChild(card);
    }
    container.appendChild(frag);
  }

  // -------------------------------------------------------------------------
  // Tab 4：受控工程终端、运行时服务槽与轨迹导出（Spec 007）
  // -------------------------------------------------------------------------

  function clearTerminal() {
    terminalBlocks.clear();
    activeTerminalRunId = '';
    const logEl = byId('wb-terminal-log');
    if (!logEl) return;
    logEl.textContent = '';
    const empty = document.createElement('div');
    empty.className = 'wb-pane-empty muted';
    empty.textContent = '等待命令流或点击「运行校验」执行受控工程检查';
    logEl.appendChild(empty);
  }

  /**
   * 去除终端空态提示并限制最大输出块数量，防止长会话 DOM 膨胀。
   *
   * @param {HTMLElement} logEl
   */
  function pruneTerminalContainer(logEl) {
    const emptyEl = logEl.querySelector('.wb-pane-empty');
    if (emptyEl) emptyEl.remove();
    while (logEl.children.length >= MAX_TERMINAL_ENTRIES) {
      const first = /** @type {HTMLElement | null} */ (logEl.firstElementChild);
      if (!first) break;
      const staleId = first.dataset.termId;
      if (staleId) terminalBlocks.delete(staleId);
      first.remove();
    }
  }

  /**
   * 向受控工程终端 `#wb-terminal-log` 追加或更新流式命令输出块。
   *
   * @param {string | {
   *   id?: string;
   *   tool?: string;
   *   command?: string;
   *   text?: string;
   *   stream?: string;
   *   done?: boolean;
   *   ok?: boolean;
   *   durationMs?: number;
   * }} chunk
   */
  function appendTerminalChunk(chunk) {
    const logEl = byId('wb-terminal-log');
    if (!logEl) return;

    const data = typeof chunk === 'string' ? { text: chunk } : chunk || {};
    const id =
      typeof data.id === 'string' && data.id.trim() ? data.id.trim() : `term-${(terminalSeq += 1)}`;
    const text = typeof data.text === 'string' ? data.text : '';

    let block = terminalBlocks.get(id);
    if (!block) {
      pruneTerminalContainer(logEl);

      const entry = document.createElement('div');
      entry.className = 'wb-term-entry';
      entry.dataset.termId = id;

      const head = document.createElement('div');
      head.className = 'wb-term-head';

      const cmdEl = document.createElement('span');
      cmdEl.className = 'wb-term-cmd mono';
      const titleText =
        (typeof data.command === 'string' && data.command.trim()) ||
        (typeof data.tool === 'string' && data.tool.trim()) ||
        'command';
      cmdEl.textContent = titleText;
      cmdEl.title = titleText;

      const durEl = document.createElement('span');
      durEl.className = 'wb-term-dur mono';

      const badge = document.createElement('span');
      badge.className = 'wb-term-badge running';
      badge.textContent = '运行中';

      head.appendChild(cmdEl);
      head.appendChild(durEl);
      head.appendChild(badge);

      const body = document.createElement('pre');
      body.className = 'wb-term-body mono';

      entry.appendChild(head);
      entry.appendChild(body);
      logEl.appendChild(entry);

      block = { entry, body, badge, dur: durEl, hasStreamed: false };
      terminalBlocks.set(id, block);
    }

    if (text) {
      block.body.textContent = `${block.body.textContent || ''}${text}`;
      block.hasStreamed = true;
    }

    if (typeof data.durationMs === 'number' && Number.isFinite(data.durationMs)) {
      block.dur.textContent = formatDurationMs(data.durationMs);
    }

    if (data.done) {
      const ok = data.ok !== false;
      block.badge.className = ok ? 'wb-term-badge ok' : 'wb-term-badge fail';
      block.badge.textContent = ok ? '通过' : '失败';
      block.entry.dataset.status = ok ? 'ok' : 'fail';
      if (!block.body.textContent) {
        block.body.textContent = ok ? '（无输出）' : '（执行失败，无输出）';
      }
    }

    logEl.scrollTop = logEl.scrollHeight;
  }

  /**
   * 渲染 `web.verify.result` 工程校验结果到 `#wb-terminal-log`。
   *
   * @param {{
   *   ok?: boolean;
   *   digest?: string;
   *   results?: Array<{
   *     name?: string;
   *     command?: string;
   *     ok?: boolean;
   *     output?: string;
   *     durationMs?: number;
   *   }>;
   * } | null | undefined} payload
   */
  function renderVerifyResult(payload) {
    const btnVerify = /** @type {HTMLButtonElement | null} */ (byId('wb-btn-verify-run'));
    if (btnVerify) btnVerify.disabled = false;

    const data = payload && typeof payload === 'object' ? payload : {};
    const results = Array.isArray(data.results) ? data.results : [];
    const batchId = `verify-${(terminalSeq += 1)}`;

    if (results.length === 0) {
      const digest =
        typeof data.digest === 'string' && data.digest.trim()
          ? data.digest.trim()
          : data.ok
            ? '工程校验通过'
            : '未探测到可执行的安全校验命令';
      appendTerminalChunk({
        id: batchId,
        command: 'verify_checks',
        text: digest,
        done: true,
        ok: Boolean(data.ok),
      });
      return;
    }

    for (let i = 0; i < results.length; i += 1) {
      const item = results[i] || {};
      const label = [item.name, item.command].filter(Boolean).join(' · ') || `校验 #${i + 1}`;
      appendTerminalChunk({
        id: `${batchId}-${i}`,
        tool: 'verify_checks',
        command: label,
        text: typeof item.output === 'string' ? item.output : '',
        done: true,
        ok: item.ok !== false,
        durationMs: item.durationMs,
      });
    }
  }

  /**
   * 渲染 `web.services.status` 返回的运行时服务槽、校验项与沙箱状态。
   *
   * @param {{
   *   workspaceRoot?: string;
   *   harnessConfigSource?: string | null;
   *   harnessWarnings?: string[];
   *   protectedPaths?: string[];
   *   verifyCommands?: Array<{ name?: string; command?: string; source?: string }>;
   *   sandboxMode?: string;
   *   sandboxWarnings?: string[];
   *   worktreeSupported?: boolean;
   *   agent?: string;
   *   model?: string;
   *   registeredHooks?: string[];
   *   declarativeHooks?: DeclarativeHooksStatus | null;
   *   slots?: Array<{ name?: string; label?: string; status?: string; count?: number }>;
   * } | null | undefined} payload
   */
  function renderServicesStatus(payload) {
    const listEl = byId('wb-services-list');
    if (!listEl) return;
    listEl.textContent = '';

    const data = payload && typeof payload === 'object' ? payload : {};

    // 1. 紧凑运行态概览（Agent/模型、沙箱、Worktree、Harness 配置来源）
    const metaGrid = document.createElement('div');
    metaGrid.className = 'wb-svc-meta-grid';
    /** @type {Array<[string, string]>} */
    const metaPairs = [
      [
        '沙箱隔离',
        typeof data.sandboxMode === 'string' && data.sandboxMode ? data.sandboxMode : 'none',
      ],
      ['Worktree', data.worktreeSupported ? '支持' : '不可用'],
      [
        'Agent / 模型',
        [data.agent, data.model].filter((v) => typeof v === 'string' && v.trim()).join(' · ') ||
          '—',
      ],
      [
        'Harness 配置',
        typeof data.harnessConfigSource === 'string' && data.harnessConfigSource
          ? basenameOf(data.harnessConfigSource)
          : '默认规则',
      ],
    ];
    for (const [label, value] of metaPairs) {
      const card = document.createElement('div');
      card.className = 'wb-svc-meta-card';
      const labelEl = document.createElement('span');
      labelEl.className = 'wb-svc-meta-label';
      labelEl.textContent = label;
      const valEl = document.createElement('span');
      valEl.className = 'wb-svc-meta-value';
      valEl.textContent = value;
      valEl.title = value;
      card.appendChild(labelEl);
      card.appendChild(valEl);
      metaGrid.appendChild(card);
    }
    listEl.appendChild(metaGrid);

    // 2. 扩展槽健康列表
    const slots = Array.isArray(data.slots) ? data.slots : [];
    if (slots.length > 0) {
      const slotWrap = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'wb-svc-group-title';
      title.textContent = '扩展槽状态';
      slotWrap.appendChild(title);

      const slotsEl = document.createElement('div');
      slotsEl.className = 'wb-svc-slots';
      for (const slot of slots) {
        if (!slot || typeof slot !== 'object') continue;
        const row = document.createElement('div');
        row.className = 'wb-svc-slot';
        if (slot.name) row.dataset.slot = String(slot.name);

        const dot = document.createElement('span');
        const status =
          slot.status === 'ready' ||
          slot.status === 'idle' ||
          slot.status === 'degraded' ||
          slot.status === 'disabled'
            ? slot.status
            : 'idle';
        dot.className = `wb-svc-dot ${status}`;
        dot.title = status;

        const labelEl = document.createElement('span');
        labelEl.className = 'wb-svc-slot-label';
        labelEl.textContent =
          (typeof slot.label === 'string' && slot.label) ||
          (typeof slot.name === 'string' && slot.name) ||
          'slot';

        row.appendChild(dot);
        row.appendChild(labelEl);

        if (typeof slot.count === 'number' && Number.isFinite(slot.count)) {
          const countEl = document.createElement('span');
          countEl.className = 'wb-svc-slot-count';
          countEl.textContent = String(slot.count);
          row.appendChild(countEl);
        }

        slotsEl.appendChild(row);
      }
      slotWrap.appendChild(slotsEl);
      listEl.appendChild(slotWrap);
    }

    // 3. 探测到的校验项
    const verifyCommands = Array.isArray(data.verifyCommands) ? data.verifyCommands : [];
    const verifyWrap = document.createElement('div');
    const verifyTitle = document.createElement('div');
    verifyTitle.className = 'wb-svc-group-title';
    verifyTitle.textContent = `已探测校验项 (${verifyCommands.length})`;
    verifyWrap.appendChild(verifyTitle);

    if (verifyCommands.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = '当前工作区未探测到校验脚本';
      verifyWrap.appendChild(empty);
    } else {
      const verifyList = document.createElement('div');
      verifyList.className = 'wb-svc-verify-list';
      for (const vc of verifyCommands) {
        if (!vc || typeof vc !== 'object') continue;
        const row = document.createElement('div');
        row.className = 'wb-svc-verify-item';
        const nameEl = document.createElement('span');
        nameEl.className = 'wb-svc-verify-name';
        nameEl.textContent = typeof vc.name === 'string' && vc.name ? vc.name : 'check';
        const cmdEl = document.createElement('span');
        cmdEl.className = 'wb-svc-verify-cmd';
        cmdEl.textContent = typeof vc.command === 'string' ? vc.command : '';
        cmdEl.title = cmdEl.textContent;
        row.appendChild(nameEl);
        row.appendChild(cmdEl);
        verifyList.appendChild(row);
      }
      verifyWrap.appendChild(verifyList);
    }
    listEl.appendChild(verifyWrap);

    // 4. 声明式钩子状态（.codehelm/hooks.json）
    if (data.declarativeHooks && typeof data.declarativeHooks === 'object') {
      const decl = data.declarativeHooks;
      const hookCount =
        typeof decl.count === 'number' && Number.isFinite(decl.count) && decl.count >= 0
          ? Math.floor(decl.count)
          : 0;
      const hookSource =
        typeof decl.source === 'string' && decl.source.trim() ? decl.source.trim() : '';
      const hookWarnings = Array.isArray(decl.warnings)
        ? decl.warnings.filter((w) => typeof w === 'string' && w.trim())
        : [];
      const registeredHooks = Array.isArray(data.registeredHooks)
        ? data.registeredHooks.filter((h) => typeof h === 'string' && h.trim())
        : [];

      const hooksWrap = document.createElement('div');
      hooksWrap.className = 'wb-svc-hooks-section';

      const hooksTitle = document.createElement('div');
      hooksTitle.className = 'wb-svc-group-title';
      hooksTitle.textContent = '声明式钩子 (.codehelm/hooks.json)';
      hooksWrap.appendChild(hooksTitle);

      const summaryRow = document.createElement('div');
      summaryRow.className = 'wb-svc-slot wb-svc-hooks-summary';

      const dot = document.createElement('span');
      const hookStatus = hookWarnings.length > 0 ? 'degraded' : hookCount > 0 ? 'ready' : 'idle';
      dot.className = `wb-svc-dot ${hookStatus}`;
      dot.title = hookStatus;

      const labelEl = document.createElement('span');
      labelEl.className = 'wb-svc-slot-label';
      if (hookSource) {
        labelEl.textContent = `已加载 ${hookCount} 条 · ${hookSource}`;
        labelEl.title = hookSource;
      } else if (hookCount > 0) {
        labelEl.textContent = `已加载 ${hookCount} 条声明式钩子`;
      } else {
        labelEl.textContent = '未配置 .codehelm/hooks.json';
      }

      const countBadge = document.createElement('span');
      countBadge.className = 'wb-svc-slot-count';
      countBadge.textContent = String(hookCount);

      summaryRow.append(dot, labelEl, countBadge);
      hooksWrap.appendChild(summaryRow);

      if (registeredHooks.length > 0) {
        const namesRow = document.createElement('div');
        namesRow.className = 'wb-svc-hooks-names';
        for (const hName of registeredHooks) {
          const chip = document.createElement('span');
          chip.className = 'wb-svc-hook-chip';
          chip.textContent = hName;
          namesRow.appendChild(chip);
        }
        hooksWrap.appendChild(namesRow);
      }

      if (hookWarnings.length > 0) {
        const hookWarnBox = document.createElement('div');
        hookWarnBox.className = 'wb-svc-warn-box wb-svc-hooks-warn';
        hookWarnBox.textContent = `声明式钩子告警：${hookWarnings.join(' · ')}`;
        hooksWrap.appendChild(hookWarnBox);
      }

      listEl.appendChild(hooksWrap);
    }

    // 5. 警告（沙箱 / Harness）
    const warnings = [
      ...(Array.isArray(data.sandboxWarnings) ? data.sandboxWarnings : []),
      ...(Array.isArray(data.harnessWarnings) ? data.harnessWarnings : []),
    ].filter((w) => typeof w === 'string' && w.trim());

    if (warnings.length > 0) {
      const warnBox = document.createElement('div');
      warnBox.className = 'wb-svc-warn-box';
      warnBox.textContent = warnings.join(' · ');
      listEl.appendChild(warnBox);
    }
  }

  /**
   * 收到 `web.trace.exported` 后通过 Blob + `<a download>` 触发本地下载。
   *
   * @param {{
   *   format?: string;
   *   filename?: string;
   *   content?: string;
   * } | null | undefined} payload
   * @returns {boolean}
   */
  function triggerTraceDownload(payload) {
    if (
      !payload ||
      typeof payload.content !== 'string' ||
      typeof Blob === 'undefined' ||
      typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function'
    ) {
      return false;
    }
    const isJson = payload.format === 'json';
    const filename =
      typeof payload.filename === 'string' && payload.filename.trim()
        ? payload.filename.trim()
        : isJson
          ? 'codehelm-trace.json'
          : 'codehelm-trace.md';
    const mimeType = isJson ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8';
    const blob = new Blob([payload.content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      link.remove();
      return true;
    } finally {
      if (typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(url);
      }
    }
  }

  /**
   * 处理 `tool.started` / `tool.output.delta` / `tool.executed` 终端流事件。
   *
   * @param {string} method
   * @param {any} params
   * @returns {boolean}
   */
  function handleToolEvent(method, params) {
    switch (method) {
      case 'tool.started': {
        const tool = params && typeof params.tool === 'string' ? params.tool : '';
        if (!TERMINAL_TOOL_NAMES.has(tool)) return false;
        const callId =
          params && typeof params.callId === 'string' && params.callId
            ? params.callId
            : `tool-${(terminalSeq += 1)}`;
        activeTerminalRunId = callId;
        const command =
          params && params.input && typeof params.input.command === 'string' && params.input.command
            ? params.input.command
            : tool;
        appendTerminalChunk({
          id: callId,
          tool,
          command,
          text: '',
          done: false,
        });
        return true;
      }
      case 'tool.output.delta': {
        const tool = params && typeof params.tool === 'string' ? params.tool : '';
        const callId =
          params && typeof params.callId === 'string' && params.callId
            ? params.callId
            : activeTerminalRunId;
        const isTracked = Boolean(callId && terminalBlocks.has(callId));
        if (!TERMINAL_TOOL_NAMES.has(tool) && !isTracked) return false;
        const delta =
          params && typeof params.delta === 'string'
            ? params.delta
            : params && typeof params.chunk === 'string'
              ? params.chunk
              : params && typeof params.text === 'string'
                ? params.text
                : '';
        if (!delta) return true;
        appendTerminalChunk({
          id: callId || `tool-${(terminalSeq += 1)}`,
          tool: tool || 'bash_execute',
          text: delta,
          stream: params && typeof params.stream === 'string' ? params.stream : 'stdout',
        });
        return true;
      }
      case 'tool.executed': {
        const tool = params && typeof params.tool === 'string' ? params.tool : '';
        const callId =
          params && typeof params.callId === 'string' && params.callId
            ? params.callId
            : activeTerminalRunId;
        const isTracked = Boolean(callId && terminalBlocks.has(callId));
        if (!TERMINAL_TOOL_NAMES.has(tool) && !isTracked) return false;
        const existing = callId ? terminalBlocks.get(callId) : undefined;
        const fallbackText =
          !existing || !existing.hasStreamed
            ? (params && typeof params.output === 'string' && params.output) ||
              (params && typeof params.summary === 'string' && params.summary) ||
              (params && typeof params.error === 'string' && params.error) ||
              ''
            : '';
        appendTerminalChunk({
          id: callId || `tool-${(terminalSeq += 1)}`,
          tool: tool || 'bash_execute',
          text: fallbackText,
          done: true,
          ok: !(params && (params.ok === false || params.error)),
          durationMs:
            params && typeof params.durationMs === 'number' ? params.durationMs : undefined,
        });
        if (callId && callId === activeTerminalRunId) {
          activeTerminalRunId = '';
        }
        return true;
      }
      default:
        return false;
    }
  }

  const inlineMetricsBtn = byId('wb-inline-metrics');
  if (inlineMetricsBtn) {
    inlineMetricsBtn.addEventListener('click', () => {
      setRightCollapsed(false);
      activateTab('trace');
    });
  }

  const btnVerifyRun = /** @type {HTMLButtonElement | null} */ (byId('wb-btn-verify-run'));
  if (btnVerifyRun) {
    btnVerifyRun.addEventListener('click', () => {
      btnVerifyRun.disabled = true;
      post({ kind: 'web.verify.run' });
    });
  }

  const btnTermClear = byId('wb-btn-term-clear');
  if (btnTermClear) {
    btnTermClear.addEventListener('click', () => {
      clearTerminal();
    });
  }

  const btnHooksReload = byId('wb-btn-hooks-reload');
  if (btnHooksReload) {
    btnHooksReload.addEventListener('click', () => {
      post({ kind: 'web.hooks.reload' });
    });
  }

  const btnServicesRefresh = byId('wb-btn-services-refresh');
  if (btnServicesRefresh) {
    btnServicesRefresh.addEventListener('click', () => {
      post({ kind: 'web.services.status' });
    });
  }

  const btnExportMd = byId('wb-btn-export-md');
  if (btnExportMd) {
    btnExportMd.addEventListener('click', () => {
      post({
        kind: 'web.trace.export',
        format: 'markdown',
        sessionId: safeCtx.state ? safeCtx.state.currentSessionId : undefined,
      });
    });
  }

  const btnExportJson = byId('wb-btn-export-json');
  if (btnExportJson) {
    btnExportJson.addEventListener('click', () => {
      post({
        kind: 'web.trace.export',
        format: 'json',
        sessionId: safeCtx.state ? safeCtx.state.currentSessionId : undefined,
      });
    });
  }

  return {
    renderCostCards,
    appendTerminalChunk,
    clearTerminal,
    renderVerifyResult,
    renderServicesStatus,
    triggerTraceDownload,
    handleToolEvent,
  };
}
