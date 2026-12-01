/**
 * 状态栏 / 会话标识 / 状态横幅 / 空态建议项（批次 8 从 media/webview.js 抽出）。
 *
 * 这一组是"面板的被动显示面"：状态行、Agent 徽标、余额 chip、会话标题、运行态、横幅、起点建议。
 * 它们几乎不产生副作用（除 setRunning 会改输入区按钮），因此归为一处最省心。
 */
import { daemonStateLabel } from '../statusLabel.ts';
import { formatTokens } from '../usageSummary.ts';
import { SUGGESTION_POOL, SUGGEST_ICONS, pickSuggestions, demoSuggestions } from './suggestions.js';

export function createStatusBar(ctx) {
  const { el, vscode, dom, state, api } = ctx;
  const {
    statusEl,
    connDot,
    agentModeEl,
    modelPopover,
    balanceEl,
    usageEl,
    metaBar,
    sessionTitleEl,
    inputEl,
    btnSend,
    btnCancel,
    composerHint,
    stateBanner,
    stateBannerTag,
    stateBannerText,
    btnStateAction,
    suggestEl,
    worktreeBar,
    worktreeBranchEl,
    worktreeStatusEl,
    worktreeStrategyEl,
    worktreeOrphans,
    worktreeOrphansSummary,
    worktreeOrphansList,
  } = dom;

  // -------------------------------------------------------------------------
  // 状态行
  // -------------------------------------------------------------------------

  function setStatus(status, detail) {
    statusEl.className = 'status ' + (status || '');
    connDot.className = 'dot ' + (status || '');
    // 文案走共享模块（src/statusLabel.ts）：状态栏与面板不会各写一份、也不会漂移
    const label = daemonStateLabel(status);
    statusEl.textContent = detail ? label + ' — ' + detail : label;
    statusEl.title = detail || '';
  }

  /** 徽标只显示「当前模型」；mock 没有模型可显示，才回退到这个短标签。 */
  const AGENT_LABEL = { mock: '演示模式' };
  const AGENT_TITLE = {
    mock: '演示模式（未配置 API Key 或本地模型）· 点击打开模型设置',
    real: '当前模型 · 点击切换服务商或模型',
  };
  /** 演示模式横幅文案：按 daemon 回报的成因区分措辞，缺失时给通用兜底 */
  const DEMO_REASON_TEXT = {
    'no-api-key':
      '未配置模型 Key，当前为演示模式；填入 API Key 或切换免 Key 的 Ollama 本地模型即可开始使用。',
    'forced-mock': '当前处于演示模式（agent=mock），回复由内置模拟器生成。',
  };
  const DEMO_FALLBACK_TEXT = '当前处于演示模式，回复由内置模拟器生成。';

  // -------------------------------------------------------------------------
  // 状态横幅（受限模式 / 演示模式共用同一块 UI）
  // -------------------------------------------------------------------------

  /**
   * 渲染状态横幅。两个来源互斥，**受限模式优先**：
   * 未受信任时 daemon 根本没启动，此时再说"没配 Key 所以是模拟回复"纯属误导。
   */
  function renderStateBanner() {
    const restricted = state.trustGate && state.trustGate.blocked ? state.trustGate.banner : null;
    if (restricted) {
      showStateBanner({
        tag: restricted.tag,
        text: restricted.text,
        action: 'trust',
        actionLabel: restricted.actionLabel,
      });
      return;
    }
    if (state.demoBannerMessage) {
      showStateBanner({
        tag: AGENT_LABEL.mock,
        text: state.demoBannerMessage,
        action: 'settings',
        actionLabel: '配置模型',
      });
      return;
    }
    showStateBanner(null);
  }

  function showStateBanner(banner) {
    if (!banner) {
      stateBanner.hidden = true;
      state.bannerAction = '';
      return;
    }
    stateBannerTag.textContent = banner.tag;
    stateBannerText.textContent = banner.text;
    btnStateAction.textContent = banner.actionLabel;
    state.bannerAction = banner.action || '';
    stateBanner.hidden = false;
  }

  /** 工作区信任（init 快照 / 用户信任后推来的 trust.info） */
  function setTrustGate(gate) {
    state.trustGate = gate || null;
    renderStateBanner();
  }

  /**
   * 同步 Agent 实现信息（init 快照 / 每次握手后的 agent.info）。
   *
   * 这是"消除静默降级成 mock"的落点：没配 Key 时要**显式告诉用户**现在不是真模型，
   * 而不是让关键字模拟循环的回复冒充模型回答。
   */
  function setAgentInfo(info) {
    const agent = info && info.agent;
    const model = info && info.model;
    state.currentAgent = agent || '';
    if (info && typeof info.worktreeSupported === 'boolean') {
      state.worktreeSupported = info.worktreeSupported;
      if (dom.btnWorktreeMode) {
        dom.btnWorktreeMode.disabled = !info.worktreeSupported;
      }
    }
    const isMock = agent === 'mock';

    // mock 专属入口（关键字"咒语"演示）不混在真实模型的主路径里。
    // querySelectorAll 的静态类型只到 Element，hidden 是 HTMLElement 上的属性，故收窄一次。
    const demoNodes = /** @type {NodeListOf<HTMLElement>} */ (
      document.querySelectorAll('[data-demo-only]')
    );
    for (const node of demoNodes) {
      node.hidden = !isMock;
    }

    if (!agent && !model) {
      agentModeEl.hidden = true;
      state.demoBannerMessage = null;
      renderStateBanner();
      return;
    }
    agentModeEl.className = 'meta-chip clickable' + (isMock ? ' warn' : '');
    // 只显示当前模型名：`真实模型 · ` 这个定语是多余的——能列出模型名就说明在跑真模型，
    // 而"当前不是真模型"由状态横幅专门负责讲清（见 DEMO_REASON_TEXT）。
    // mock 下模型名没有意义（关键字模拟不调用模型），所以只显示「演示模式」。
    agentModeEl.textContent = isMock ? AGENT_LABEL.mock : model || '';
    agentModeEl.hidden = !agentModeEl.textContent;
    agentModeEl.title = AGENT_TITLE[agent] || '';

    const reason = (info && info.agentReason) || '';
    state.demoBannerMessage = isMock ? DEMO_REASON_TEXT[reason] || DEMO_FALLBACK_TEXT : null;
    renderStateBanner();
  }

  /**
   * 账户余额 chip（状态行，模型名右侧）。
   *
   * **只在"可用"时显示**：拿不到（未配 Key / 非 DeepSeek 官方端点 / 上游没这个接口）
   * 就整块隐藏，而不是显示 `0` 或 `--` —— 0 余额是个很重的结论，不能靠兜底值给出。
   * 文案、警示色与悬停提示都由扩展算好（唯一出口在 `src/accountBalance.ts`），这里只渲染。
   */
  function setBalance(params) {
    const p = params || {};
    if (!p.available || !p.text) {
      balanceEl.hidden = true;
      balanceEl.textContent = '';
      balanceEl.title = '';
      return;
    }
    balanceEl.hidden = false;
    balanceEl.textContent = p.text;
    // 余额不足用既有的警示色（复用 .meta-chip.warn，不另造一套）
    balanceEl.className = 'meta-chip' + (p.insufficient ? ' warn' : '');
    balanceEl.title = p.title || '';
  }

  /**
   * 本场会话用量 chip（状态行，模型名右侧）。
   *
   * `null` = 隐藏。只在会话结束时由 `renderUsage` 调一次 —— 会话进行中不显示：
   * 数字一边涨一边显，除了分心没有别的效果，而"这一场花了多少"是复盘信息。
   *
   * `≈` 前缀不可省：本地用量是按字符数估算的。这个符号和轨迹抽屉里的说明要一起出现，
   * 否则用户很容易把它当账单数字去对账。
   */
  function setUsageChip(summary) {
    if (!summary || !summary.calls) {
      usageEl.hidden = true;
      usageEl.textContent = '';
      usageEl.title = '';
      return;
    }
    usageEl.hidden = false;
    usageEl.textContent = (summary.estimated ? '≈' : '') + formatTokens(summary.total) + ' tok';
    const cached =
      typeof summary.cached === 'number' && Number.isFinite(summary.cached) && summary.cached > 0
        ? summary.cached
        : 0;
    usageEl.title =
      `本场会话约 ${summary.total} token，${summary.calls} 次模型调用` +
      (summary.estimated ? '（按字符数估算，不是账单）' : '（上游返回的 usage）') +
      (cached > 0 ? ` · 缓存命中 ${cached} token` : '') +
      ' · 点击查看明细';
  }

  /**
   * 记录当前会话号。
   *
   * 会话号是排障信息（`.codehelm/trajectory/<sessionId>.jsonl` 就按它命名），但对使用者毫无意义，
   * 常驻在状态行上纯属噪音（原先那枚 `session sess_xxx` 徽标已移除）。
   * 现改为落到 `#meta-bar` 的 `data-session` 与悬停提示：平时看不见，需要时悬停 / devtools 可查。
   */
  function setSession(id) {
    const text = id ? String(id) : '';
    state.currentSessionId = text;
    metaBar.dataset.session = text;
    metaBar.title = text ? 'session ' + text : '';
  }

  /** 更新 Git Worktree 隔离状态操作条（null = 隐藏）。 */
  function setWorktreeInfo(wt) {
    state.currentWorktree = wt || null;
    if (!worktreeBar) return;
    if (!wt) {
      worktreeBar.hidden = true;
      if (worktreeBranchEl) worktreeBranchEl.textContent = '';
      if (worktreeStatusEl) worktreeStatusEl.textContent = '';
      return;
    }
    worktreeBar.hidden = false;
    if (worktreeBranchEl) worktreeBranchEl.textContent = wt.branch || '';
    if (worktreeStatusEl) {
      const statusText =
        wt.status === 'conflict'
          ? '存在合并冲突（已保留工作树）'
          : wt.status === 'orphaned'
            ? '历史隔离工作树'
            : wt.baseCommit
              ? `基线 ${String(wt.baseCommit).slice(0, 8)}`
              : '运行中';
      worktreeStatusEl.textContent = statusText;
    }
  }

  function currentWorktreeStrategy() {
    const v = worktreeStrategyEl ? worktreeStrategyEl.value : 'squash';
    return v === 'merge' ? 'merge' : 'squash';
  }

  /** 渲染未清理的孤儿/历史隔离工作树列表（空则隐藏）。 */
  function renderWorktreeOrphans(list) {
    if (!worktreeOrphans || !worktreeOrphansList) return;
    const items = Array.isArray(list) ? list : [];
    worktreeOrphansList.textContent = '';
    if (items.length === 0) {
      worktreeOrphans.hidden = true;
      if (worktreeOrphansSummary) worktreeOrphansSummary.textContent = '';
      return;
    }
    worktreeOrphans.hidden = false;
    if (worktreeOrphansSummary) {
      worktreeOrphansSummary.textContent = `发现 ${items.length} 个未清理的隔离工作树`;
    }
    for (const wt of items) {
      if (!wt || !wt.sessionId) continue;
      const row = el('div', 'worktree-orphan-row');
      const meta = el('div', 'worktree-orphan-meta');
      meta.appendChild(el('span', 'worktree-branch mono', wt.branch || wt.sessionId));
      const tagText =
        wt.status === 'orphaned' ? '重启遗留' : wt.status === 'conflict' ? '存在冲突' : '未清理';
      meta.appendChild(el('span', 'muted', tagText));

      const actions = el('div', 'worktree-orphan-actions');
      const diffBtn = el('button', 'btn-sm', '查看改动');
      diffBtn.type = 'button';
      diffBtn.addEventListener('click', () =>
        vscode.postMessage({ kind: 'worktree.diff', sessionId: wt.sessionId }),
      );
      const mergeBtn = el('button', 'btn-sm primary', '合并');
      mergeBtn.type = 'button';
      mergeBtn.addEventListener('click', () =>
        vscode.postMessage({
          kind: 'worktree.merge',
          sessionId: wt.sessionId,
          strategy: currentWorktreeStrategy(),
        }),
      );
      const discardBtn = el('button', 'btn-sm danger', '丢弃');
      discardBtn.type = 'button';
      discardBtn.addEventListener('click', () =>
        vscode.postMessage({ kind: 'worktree.discard', sessionId: wt.sessionId }),
      );

      actions.appendChild(diffBtn);
      actions.appendChild(mergeBtn);
      actions.appendChild(discardBtn);
      row.appendChild(meta);
      row.appendChild(actions);
      worktreeOrphansList.appendChild(row);
    }
  }

  /** 会话标题：有就显示在顶栏标识右侧，没有则整块收起（不留空白占位） */
  function setSessionTitle(title) {
    const text = String(title || '').trim();
    sessionTitleEl.textContent = text;
    sessionTitleEl.hidden = !text;
    sessionTitleEl.title = text;
  }

  /** 根据 VS Code 界面语言自适应输入框占位文案（默认中文，英文环境切英文）。 */
  function setLocale(locale) {
    const raw = String(locale || '').trim();
    state.locale = raw || 'zh';
    if (!inputEl) return;
    const isZh = !raw || raw.toLowerCase().startsWith('zh');
    inputEl.placeholder = isZh ? '尽管提问，@ 引用上下文' : 'Ask anything, @ to mention';
  }

  function setRunning(r) {
    state.running = r;
    btnSend.disabled = r;
    btnSend.hidden = r;
    btnCancel.hidden = !r;
    btnSend.title = r ? '处理中…' : '发送（Enter）';
    btnSend.setAttribute('aria-label', r ? '处理中…' : '发送');
    composerHint.textContent = r
      ? 'Esc 停止当前回答'
      : state.planModeEnabled
        ? '计划模式：先出方案，批准后执行'
        : state.devModeEnabled
          ? '开发模式：只读与测试命令自动放行，写盘仍走 Diff'
          : state.worktreeModeEnabled
            ? '隔离模式：改动限定在独立 Git Worktree，审阅后再合并'
            : 'Enter 发送 · @ 引用';
  }

  // -------------------------------------------------------------------------
  // 快捷模型切换浮层（v1.1：点击底部模型 chip 弹出）
  // -------------------------------------------------------------------------

  function closeModelPopover() {
    if (modelPopover) {
      modelPopover.hidden = true;
      modelPopover.textContent = '';
    }
  }

  function toggleModelPopover() {
    if (!modelPopover) {
      api.openSheet('settings');
      return;
    }
    if (!modelPopover.hidden) {
      closeModelPopover();
      return;
    }
    if (state.currentAgent === 'mock') {
      api.openSheet('settings');
      return;
    }
    vscode.postMessage({ kind: 'models.quickList' });
  }

  function renderModelPopover(params) {
    if (!modelPopover) return;
    const p = params || {};
    const models = Array.isArray(p.models) ? p.models : [];
    const current = String(p.current || '');
    modelPopover.textContent = '';

    const head = el('div', 'model-popover-head');
    head.appendChild(
      el('span', 'model-popover-title', `切换模型 · ${p.providerLabel || '当前服务商'}`),
    );
    modelPopover.appendChild(head);

    const list = el('div', 'model-popover-list');
    for (const m of models) {
      if (!m || !m.id) continue;
      const active = m.id === current;
      const btn = el('button', 'model-popover-item' + (active ? ' active' : ''));
      btn.type = 'button';
      btn.setAttribute('role', 'menuitemradio');
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
      btn.appendChild(el('span', 'model-popover-check', active ? '✓' : ''));
      btn.appendChild(el('span', 'model-popover-label', m.label || m.id));
      btn.addEventListener('click', () => {
        closeModelPopover();
        if (m.id !== current) {
          vscode.postMessage({ kind: 'model.quickSwitch', model: m.id });
        }
      });
      list.appendChild(btn);
    }
    modelPopover.appendChild(list);

    const foot = el('button', 'model-popover-foot', '打开完整模型设置…');
    foot.type = 'button';
    foot.addEventListener('click', () => {
      closeModelPopover();
      api.openSheet('settings');
    });
    modelPopover.appendChild(foot);
    modelPopover.hidden = false;
  }

  // -------------------------------------------------------------------------
  // 空态建议项
  // -------------------------------------------------------------------------

  function suggestionButton(item) {
    const btn = el('button', 'suggest-item');
    btn.type = 'button';
    btn.dataset.prompt = item.prompt;
    if (item.demoOnly) {
      btn.dataset.demoOnly = '1';
      // 演示模式专属项只在 mock 下露面（真实模型不需要关键字「咒语」这把钥匙）
      btn.hidden = state.currentAgent !== 'mock';
    }
    const icon = el('span', 'suggest-icon');
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = SUGGEST_ICONS[item.icon] || '';
    const body = el('span', 'suggest-body');
    body.appendChild(el('b', '', item.bold));
    body.appendChild(document.createTextNode(' ' + item.text));
    btn.appendChild(icon);
    btn.appendChild(body);
    return btn;
  }

  /**
   * 重建空态建议项。每次空态出现（首屏 / 新建会话 / 切换会话）都换一组：
   * 池子与轮换规则见 src/webview/suggestions.js —— 写死的几条看第二眼就成装饰了。
   */
  function renderSuggestions(seed) {
    if (!suggestEl) return;
    suggestEl.textContent = '';
    for (const item of pickSuggestions(SUGGESTION_POOL, seed)) {
      suggestEl.appendChild(suggestionButton(item));
    }
    for (const item of demoSuggestions(SUGGESTION_POOL)) {
      suggestEl.appendChild(suggestionButton(item));
    }
  }

  return {
    setStatus,
    setAgentInfo,
    setBalance,
    setUsageChip,
    setSession,
    setSessionTitle,
    setWorktreeInfo,
    renderWorktreeOrphans,
    setLocale,
    setRunning,
    setTrustGate,
    renderSuggestions,
    toggleModelPopover,
    closeModelPopover,
    renderModelPopover,
  };
}
