/**
 * 历史会话 / 覆盖面板 / 设置表单 / 信任白名单（批次 8 从 media/webview.js 抽出）。
 *
 * 这一组都是"侧滑面板里的内容"：历史列表、设置表单、迹线面板共用同一套开合逻辑
 * （`openSheet` / `closeSheets` 三者互斥）。归一处避免"开一个忘关另一个"这类漏改。
 *
 * 跨模块调用（回放历史要清空消息区、再逐条画消息）走 `ctx.api`。
 */
import { MODEL_PRESETS, detectModelPreset, getModelPreset } from '../modelPresets.ts';

export function createHistory(ctx) {
  const { el, vscode, dom, state, api } = ctx;
  const {
    historySearch,
    historyList,
    historyPanel,
    settingsPanel,
    trajectoryBox,
    settingsMsg,
    btnSettingsRestart,
    providerPresetsEl,
    presetDescEl,
    apiKeyHintEl,
    settingsAdvancedEl,
    inpApiKey,
    inpModel,
    modelHintEl,
    inpBaseURL,
    inpProvider,
    inpPreset,
    inpMaxRounds,
    inpTemperature,
    trustListEl,
    memoryListEl,
  } = dom;

  // -------------------------------------------------------------------------
  // 历史会话（A3）
  // -------------------------------------------------------------------------

  function renderFilteredHistory() {
    const raw = Array.isArray(state.historyList) ? state.historyList : [];
    const query = historySearch ? historySearch.value.trim().toLowerCase() : '';
    const list = query
      ? raw.filter((s) =>
          String((s && s.title) || '')
            .toLowerCase()
            .includes(query),
        )
      : raw;
    historyList.textContent = '';
    if (list.length === 0) {
      historyList.appendChild(
        el('div', 'history-empty', query ? '未找到匹配的历史会话' : '暂无历史会话'),
      );
      return;
    }
    for (const s of list) {
      const item = el('div', 'history-item');
      item.tabIndex = 0;
      const main = el('div', 'history-item-main');
      main.appendChild(el('div', 'history-item-title', s.title || '(空会话)'));
      const meta = new Date(s.createdAt).toLocaleString() + ' · ' + s.messageCount + ' 条消息';
      main.appendChild(el('div', 'history-item-meta', meta));

      const exportBtn = el('button', 'btn-sm history-export-btn', '导出');
      exportBtn.type = 'button';
      exportBtn.title = '导出该会话为 Markdown';
      exportBtn.setAttribute('aria-label', '导出历史会话');
      exportBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        vscode.postMessage({ kind: 'history.export', sessionId: s.sessionId });
      });
      exportBtn.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
      });

      item.append(main, exportBtn);
      const open = () => vscode.postMessage({ kind: 'history.open', sessionId: s.sessionId });
      item.addEventListener('click', () => {
        closeSheets();
        open();
      });
      item.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      });
      historyList.appendChild(item);
    }
  }

  function renderHistory(list) {
    state.historyList = Array.isArray(list) ? list.slice() : [];
    renderFilteredHistory();
  }

  if (historySearch) {
    historySearch.addEventListener('input', renderFilteredHistory);
  }

  // 回放历史会话：清空视图后按 role 渲染完整消息（统一走 renderMarkdown 净化）
  function renderHistoryMessages(rec) {
    api.clearMessages();
    if (!rec || !Array.isArray(rec.messages)) return;
    api.setSessionTitle(rec.title);
    for (const m of rec.messages) {
      if (m.role === 'user') api.addUser(m.text);
      else if (m.role === 'assistant') api.addAssistantHtml(m.text);
      else api.addSystem(m.text);
    }
    ctx.scrollBottom(true);
  }

  // -------------------------------------------------------------------------
  // 设置面板（A4）
  // -------------------------------------------------------------------------

  /** 打开指定覆盖面板（history / settings / trajectory 三者互斥，同一时刻只开一个）。 */
  function openSheet(which) {
    historyPanel.hidden = which !== 'history';
    settingsPanel.hidden = which !== 'settings';
    trajectoryBox.hidden = which !== 'trajectory';
    if (which !== 'settings') return;
    settingsMsg.textContent = '';
    btnSettingsRestart.hidden = true;
    btnSettingsRestart.disabled = false;
    vscode.postMessage({ kind: 'settings.get' });
    vscode.postMessage({ kind: 'trust.list' }); // B1：同步加载信任规则
    vscode.postMessage({ kind: 'memory.list' }); // 长期记忆：同步加载条目
  }

  function closeSheets() {
    historyPanel.hidden = true;
    settingsPanel.hidden = true;
    trajectoryBox.hidden = true;
  }

  /**
   * 模型下拉：选项由扩展给出（唯一数据源，来源可能是在线列表 / 内置快照 / 当前配置项），
   * 这里只负责渲染，不猜模型名。
   *
   * 两条必须守住的行为：
   *  ① 打开面板时传 `selected`（= 当前配置值）；异步刷新推来的列表不带 `selected`
   *     → 保留用户此刻的选择，后台刷新不会把用户刚点的选项弹回上一个；
   *  ② 列表为空时**什么都不做** —— 宁可留着旧列表，也不要把字段清空（空值提交会改坏配置）。
   */
  function applyModelOptions(params) {
    const models = (params && params.models) || [];
    const prev = inpModel.value;
    const ids = [];
    // 先构建到游离 fragment 里，**最后**才提交到 DOM：
    // 空列表那条提前返回必须发生在"清空现有选项"之前，否则失败一次就变成空下拉。
    const frag = document.createDocumentFragment();
    for (const m of models) {
      const id = m && typeof m.id === 'string' ? m.id : '';
      if (!id || ids.indexOf(id) >= 0) continue; // 去重 + 挡脏数据
      ids.push(id);
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = (m && m.label) || id;
      frag.appendChild(opt);
    }
    if (ids.length === 0) return;
    inpModel.textContent = '';
    inpModel.appendChild(frag);
    const want = (params && params.selected) || prev;
    inpModel.value = ids.indexOf(want) >= 0 ? want : ids[0];
    modelHintEl.textContent = (params && params.modelsHint) || '';
  }

  /**
   * 下拉里没有该值就先补一个选项。
   *
   * 预设这类字段在面板里是固定单选，但配置文件里可能存着历史值；若不补选项，
   * `<select>.value = 'x'` 会落成空串，提交时把用户存过的值**悄悄改写成缺省**。
   */
  function ensureOption(sel, value) {
    if (!sel || !value) return;
    for (const opt of sel.options) {
      if (opt.value === value) return;
    }
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = value;
    sel.appendChild(opt);
  }

  function updatePresetUI(presetId) {
    state.activePresetId = presetId;
    const preset = getModelPreset(presetId) || MODEL_PRESETS[0];
    if (providerPresetsEl) {
      const buttons = providerPresetsEl.querySelectorAll('.preset-chip');
      for (const b of buttons) {
        const btn = /** @type {HTMLButtonElement} */ (b);
        const on = btn.dataset.presetId === preset.id;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      }
    }
    if (presetDescEl) presetDescEl.textContent = preset.hint;
    if (apiKeyHintEl) {
      apiKeyHintEl.textContent = preset.requiresApiKey
        ? '加密保存在系统密钥库，不写入项目或明文配置。'
        : '本地模型或免鉴权服务可直接留空。';
    }
    inpApiKey.placeholder = state.hasApiKey
      ? '已设置（留空不修改）'
      : preset.keyPlaceholder || '未设置';
  }

  /** 渲染服务商预设按钮组（幂等：只建一次，后续通过 updatePresetUI 切高亮）。 */
  function renderProviderPresets() {
    if (!providerPresetsEl || providerPresetsEl.childElementCount > 0) return;
    for (const preset of MODEL_PRESETS) {
      const btn = el('button', 'preset-chip');
      btn.type = 'button';
      btn.dataset.presetId = preset.id;
      btn.setAttribute('aria-pressed', 'false');
      btn.appendChild(el('span', 'preset-chip-name', preset.label));
      if (preset.badge) btn.appendChild(el('span', 'preset-chip-badge', preset.badge));
      btn.addEventListener('click', () => selectProviderPreset(preset.id));
      providerPresetsEl.appendChild(btn);
    }
  }

  /** 用户点击某个服务商预设：填入端点与协议、立即探测可用模型（如 Ollama 本地模型）。 */
  function selectProviderPreset(presetId) {
    const preset = getModelPreset(presetId);
    if (!preset) return;
    if (preset.id === 'custom') {
      if (settingsAdvancedEl) settingsAdvancedEl.open = true;
      updatePresetUI('custom');
      inpBaseURL.focus();
      return;
    }
    inpBaseURL.value = preset.baseURL;
    inpProvider.value = preset.provider;
    updatePresetUI(preset.id);
    if (preset.fallbackModels && preset.fallbackModels.length > 0) {
      applyModelOptions({
        models: preset.fallbackModels.map((m) => ({
          id: m.id,
          label: m.label,
          source: 'builtin',
        })),
        modelsHint:
          preset.id === 'ollama'
            ? '正在自动探测本机 Ollama 已安装的模型…'
            : `正在刷新 ${preset.label} 可用模型列表…`,
        selected: preset.fallbackModels[0].id,
      });
    }
    probeCurrentModels();
  }

  /** 主动向扩展请求探测当前表单端点的模型列表（不落盘配置）。 */
  function probeCurrentModels() {
    const baseURL = inpBaseURL.value.trim();
    const provider = inpProvider.value.trim() || 'auto';
    const apiKey = inpApiKey.value.trim();
    const currentModel = inpModel.value.trim();
    modelHintEl.textContent = '正在刷新可用模型列表…';
    vscode.postMessage({
      kind: 'settings.probeModels',
      probe: { baseURL, provider, apiKey: apiKey || undefined, currentModel },
    });
  }

  /** 用户手动编辑 Base URL 或协议时，同步预设按钮高亮。 */
  function syncPresetFromInputs() {
    renderProviderPresets();
    const detected = detectModelPreset(inpBaseURL.value, inpProvider.value);
    updatePresetUI(detected);
  }

  function fillSettings(params) {
    renderProviderPresets();
    const cfg = (params && params.config) || {};
    state.hasApiKey = !!(params && params.hasApiKey);
    // 顺序要紧：先建 option 再设值 —— <select> 的 value 只在对应 option 存在时才生效
    applyModelOptions({
      models: params && params.models,
      modelsHint: params && params.modelsHint,
      selected: cfg.model,
    });
    inpBaseURL.value = cfg.baseURL || '';
    inpProvider.value = cfg.provider || 'auto';
    const detected = detectModelPreset(cfg.baseURL, cfg.provider);
    updatePresetUI(detected);
    if (settingsAdvancedEl && detected === 'custom') settingsAdvancedEl.open = true;
    // 预设是下拉（固定单选）—— 先把配置值保成选项，再设值，避免落成空串后反手改写配置
    const preset = cfg.preset || 'default';
    ensureOption(inpPreset, preset);
    inpPreset.value = preset;
    // 数值字段：缺失时留空，**不要写 0** —— 输入框显示 "0" 会让用户以为上限就是 0。
    inpMaxRounds.value = cfg.maxToolRounds == null ? '' : String(cfg.maxToolRounds);
    // 采样温度：null / undefined = 用户从没配过 → 留空。不要写 0.2 或 0：温度 0 是**合法值**，
    // 显示成具体数字会让"没配"和"配成了这个数"混为一谈。
    inpTemperature.value = cfg.temperature == null ? '' : String(cfg.temperature);
  }

  // ---- B1 信任记忆：设置面板中的免审批白名单管理
  function renderTrust(rules) {
    trustListEl.textContent = '';
    if (!rules || rules.length === 0) {
      trustListEl.appendChild(
        el('div', 'muted trust-empty', '暂无信任命令——审批卡点「接受并记住」来添加'),
      );
      return;
    }
    for (const r of rules) {
      const row = el('div', 'trust-row');
      const kind = el(
        'span',
        'badge' + (r.kind === 'exact' ? ' warn' : ''),
        r.kind === 'exact' ? '精确' : '前缀',
      );
      const pat = el('code', 'trust-pattern', r.pattern);
      const time = el('span', 'muted trust-time', new Date(r.createdAt).toLocaleString());
      row.appendChild(kind);
      row.appendChild(pat);
      row.appendChild(time);
      trustListEl.appendChild(row);
    }
  }

  // ---- 长期记忆：设置面板中的条目管理（逐条改写 / 删除，全部清空由入口按钮负责）
  /**
   * 渲染记忆列表。
   *
   * 每条都显示原文而不是摘要：记忆会长期影响回答，用户要能一眼看出"它到底记住了什么"，
   * 摘要省下的几行恰恰是最容易出歧义的部分。
   *
   * 编辑状态**不留在 DOM 里**：整块重画时谁在改写中都会被冲掉，所以改写只允许发生在
   * 一个稳定的列表快照上（见 `enterMemoryEdit`）。
   */
  function renderMemory(entries) {
    const list = Array.isArray(entries) ? entries : [];
    memoryListEl.textContent = '';
    if (list.length === 0) {
      memoryListEl.appendChild(
        el('div', 'muted trust-empty', '暂无长期记忆——对话里说「记住……」并确认后才会出现'),
      );
      return;
    }
    for (const e of list) {
      memoryListEl.appendChild(memoryRow(e, list));
    }
  }

  /**
   * 一行的只读形态：正文 + 时间 + 编辑 / 删除。
   *
   * `list` 一路带下去，是为了改写成功后能"同一份列表改一条"重画整块 ——
   * 前端不自己拼新列表，顺序与条数就始终跟权威列表一致。
   */
  function memoryRow(e, list) {
    const row = el('div', 'trust-row');
    row.appendChild(el('span', 'memory-text', e.text || ''));
    row.appendChild(el('span', 'muted trust-time', new Date(e.createdAt).toLocaleString()));

    const editBtn = el('button', 'icon-btn', '编辑');
    editBtn.type = 'button';
    editBtn.title = '改写这一条（创建时间不变）';
    editBtn.addEventListener('click', () => enterMemoryEdit(row, e, list));
    row.appendChild(editBtn);

    const delBtn = el('button', 'icon-btn', '删除');
    delBtn.type = 'button';
    delBtn.title = '从长期记忆中删除这一条';
    delBtn.addEventListener('click', () => {
      // 先乐观移除这一行：扩展随后回传权威列表（memory.loaded）覆盖整块
      row.remove();
      vscode.postMessage({ kind: 'memory.delete', memoryId: e.id });
    });
    row.appendChild(delBtn);
    return row;
  }

  /**
   * 行内改写：整行换成「输入框 + 保存 / 取消」。
   *
   * 不用弹窗：记忆是短句，改的往往只有几个字，开一个模态再关掉比改本身还贵；
   * 弹窗还会遮住相邻条目 —— 而"改完会不会和上面那条重复"正是要对照着看的信息。
   */
  function enterMemoryEdit(row, entry, list) {
    row.textContent = '';

    const input = /** @type {HTMLInputElement} */ (el('input', 'memory-edit'));
    input.type = 'text';
    input.value = entry.text || '';
    // 与 shared/protocol.ts 的 MAX_MEMORY_TEXT 保持一致；真正的截断在 daemon 侧，
    // 这里只是别让用户白打一段会被砍掉的字。
    input.maxLength = 200;
    input.spellcheck = false;
    input.setAttribute('aria-label', '改写这条记忆');

    const save = el('button', 'icon-btn', '保存');
    save.type = 'button';
    save.title = '保存改写（Enter）';
    const cancel = el('button', 'icon-btn', '取消');
    cancel.type = 'button';
    cancel.title = '放弃这次改写（Esc）';

    const submit = () => {
      const next = input.value.trim();
      // 先按新文本重画：等服务端权威列表回来再整块覆盖。
      // 改失败时扩展会弹提示并回传旧列表，这一行会自己变回去 —— 不会停在"看起来改好了"。
      renderMemory(list.map((x) => (x.id === entry.id ? { ...x, text: next } : x)));
      vscode.postMessage({ kind: 'memory.update', memoryId: entry.id, memoryText: next });
    };

    input.addEventListener('keydown', (e) => {
      // isComposing：中文输入法里 Enter 是"上屏候选词"，不是"提交"
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        submit();
        return;
      }
      if (e.key === 'Escape') {
        // 面板的全局 Esc 会关掉整个设置抽屉；正在改写时先只取消这次改写
        e.stopPropagation();
        renderMemory(list);
      }
    });
    save.addEventListener('click', submit);
    cancel.addEventListener('click', () => renderMemory(list));

    row.appendChild(input);
    row.appendChild(save);
    row.appendChild(cancel);
    input.focus();
    input.select();
  }

  return {
    renderHistory,
    renderHistoryMessages,
    openSheet,
    closeSheets,
    applyModelOptions,
    fillSettings,
    probeCurrentModels,
    syncPresetFromInputs,
    renderTrust,
    renderMemory,
  };
}
