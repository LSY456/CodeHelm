/**
 * 消息流渲染（批次 8 从 media/webview.js 抽出）。
 *
 * 含四条线上路径：用户/系统/错误消息、assistant 流式回答、推理流、过程（工具）时间线，
 * 以及会话级迹线计数。共同点是"往消息区里画东西"，而状态全部集中在答案/推理/过程三组容器上。
 *
 * 拆分注意：这些函数在旧闭包里直接改 `answerEl` 之类的 `let`。拆出来后全部走 `state.*`，
 * 否则各模块会各持一份快照，`ensureAnswer()` 判空就会失效（回答会被续写进上一个回合的气泡）。
 */
import { renderMarkdown } from './render.js';
import { createBatcher } from './streamBatcher.js';
import { streamRenderIntervalMs } from './streamRenderPolicy.js';
import { formatTokens, summarizeTrajectory } from '../usageSummary.ts';

export function createMessages(ctx) {
  const { el, fmtDuration, addMessage, scrollBottom, addCopyAction, dom, state, api } = ctx;
  const {
    btnTrajectory,
    trajBadge,
    trajCountEl,
    trajectoryEl,
    trajectoryBox,
    usageSummaryEl,
    messagesEl,
  } = dom;

  // -------------------------------------------------------------------------
  // 消息渲染
  // -------------------------------------------------------------------------

  /**
   * 系统消息（notice）。可带一个动作按钮 —— 批次 11-3 的「回滚本次改动」就挂在这里。
   *
   * 按钮点一次就**退休**（disabled，但不移除）：这条提示本身是审计记录，事后回看要能知道
   * "当时系统确实提示过可以回滚"；而同一个按钮还能连点第二次，就等于把回滚重复执行一遍。
   */
  function addSystem(text, action) {
    const node = el('div', 'message system', text);
    if (action && action.label && action.kind) {
      const btn = el('button', 'ok-btn notice-action', action.label);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        btn.disabled = true;
        // 带上 sessionId：扩展侧据此校验「这条提示说的是不是当前会话」（见 webviewPanel）
        ctx.vscode.postMessage({ kind: action.kind, sessionId: action.sessionId });
      });
      node.appendChild(btn);
    }
    addMessage(node);
  }

  function addError(text) {
    addMessage(el('div', 'message error', '⚠ ' + text));
  }

  /**
   * 角色标记：给"谁在说话"一个固定视觉锚点。
   * 弃用左右对齐气泡的原因——窄侧栏里右对齐会压缩长 prompt，且 assistant 没有锚点，
   * 而 agent 输出的是报告/代码而非寒暄，文档式的「角色列 + 全宽正文」更接近标准 agent 工具。
   */
  function roleMark(text, cls) {
    return el('span', 'role ' + cls, text);
  }

  // 用户回合：角色标记 + 消息体 + 「Agent 看到了什么」上下文 chip（上下文保真是这个插件的核心卖点）
  function addUser(text, attachments, planMode) {
    const turn = el('div', 'turn user');
    turn.appendChild(roleMark('你', 'user'));
    const bubble = el('div', 'message user');
    bubble.innerHTML = renderMarkdown(text);
    turn.appendChild(bubble);
    const row = el('div', 'chips');
    // 计划模式也占一个 chip：事后回看时，"这条为什么先出计划"必须能一眼看出来，
    // 而开关状态本身只活在输入框上，滚动后早就看不见了。
    if (planMode) row.appendChild(el('span', 'chip chip-plan', '计划模式'));
    const chips = Array.isArray(attachments) ? attachments : [];
    for (const c of chips) {
      const label = typeof c === 'string' ? c : c && c.label;
      // 图片 chip 带 imageId：缩略图就在本地（发送时留存的预览），直接画出来。
      // 取不到预览（例如重放的历史消息）就退回文字 chip，不显示破图。
      const imageId = typeof c === 'object' && c ? c.imageId : undefined;
      const previewUrl = imageId ? state.sentImagePreviews.get(imageId) : undefined;
      if (previewUrl) {
        const box = el('div', 'chip chip-image');
        const pic = document.createElement('img');
        pic.src = previewUrl;
        pic.alt = String(label || '图片');
        pic.title = String(label || '图片');
        box.appendChild(pic);
        row.appendChild(box);
        continue;
      }
      if (label) row.appendChild(el('span', 'chip', String(label)));
    }
    if (row.childNodes.length) turn.appendChild(row);
    addMessage(turn);
    return turn;
  }

  function addAssistantHtml(md) {
    const turn = el('div', 'turn assistant');
    turn.appendChild(roleMark('CH', 'agent'));
    const body = el('div', 'message assistant md');
    body.innerHTML = renderMarkdown(md);
    turn.appendChild(body);
    addMessage(turn);
    return turn;
  }

  /**
   * 流式渲染：对**累积全文**做一次正规渲染，所以屏幕上从头到尾都是排版好的内容，
   * 不会出现 `|`、``` 、`**`、以及表格/代码里那些符号的原始形态。
   *
   * 节流间隔由 `streamRenderIntervalMs`（src/webview/streamRenderPolicy.js）给出：
   * 那里记录了实测成本与"为什么不能逐帧渲染"。流式渲染只影响过程中的观感，
   * 结束时还会完整渲染一次，最终结果与渲染时机无关。
   */
  function renderAnswerStream() {
    if (!state.answerBody) return;
    state.answerRenderedAt = Date.now();
    state.answerBody.innerHTML = renderMarkdown(state.answerRaw);
    scrollBottom();
  }

  /** 按体量节流地安排一次流式渲染：能渲就立刻渲，否则排一个尾随补渲。 */
  function scheduleAnswerRender() {
    if (!state.answerBody) return;
    const wait =
      streamRenderIntervalMs(state.answerRaw.length) - (Date.now() - state.answerRenderedAt);
    if (wait <= 0) {
      cancelAnswerRender();
      renderAnswerStream();
      return;
    }
    if (state.answerRenderTimer != null) return;
    state.answerRenderTimer = setTimeout(() => {
      state.answerRenderTimer = null;
      renderAnswerStream();
    }, wait);
  }

  function cancelAnswerRender() {
    if (state.answerRenderTimer != null) {
      clearTimeout(state.answerRenderTimer);
      state.answerRenderTimer = null;
    }
  }

  function ensureAnswer() {
    if (state.answerEl) return;
    state.answerEl = el('div', 'turn assistant');
    state.answerEl.appendChild(roleMark('CH', 'agent'));
    state.answerBody = el('div', 'message assistant md streaming', '');
    state.answerEl.appendChild(state.answerBody);
    addMessage(state.answerEl);
    state.answerRaw = '';
    // 让首次增量立刻渲染（避免"前 80ms 屏幕还是空的"，也便于同步断言）
    state.answerRenderedAt = Date.now() - streamRenderIntervalMs(0);
    state.answerBatcher = createBatcher((text) => {
      state.answerRaw += text;
      scheduleAnswerRender();
    });
  }

  function appendAssistant(delta) {
    ensureAnswer();
    state.answerBatcher.append(delta);
  }

  /**
   * 流式期间按体量节流地渲染 Markdown；结束时再做一次完整定妆渲染。
   * @param {{ collapseActivity?: boolean }} [opts]
   */
  function finishAssistant(opts) {
    if (state.answerBatcher) state.answerBatcher.flush();
    cancelAnswerRender();
    const hadAnswer = !!(state.answerBody && state.answerRaw.trim());
    if (state.answerBody) {
      const raw = state.answerRaw;
      state.answerBody.classList.remove('streaming');
      state.answerBody.innerHTML = renderMarkdown(raw);
      addCopyAction(state.answerEl, raw);
      scrollBottom();
    }
    finishReasoning();
    stopActivityTimer();
    updateActivityMeta();
    if (state.activityEl && (hadAnswer || (opts && opts.collapseActivity))) {
      state.activityEl.classList.add('collapsed');
    }
    state.answerEl = null;
    state.answerBody = null;
    state.answerBatcher = null;
    state.answerRaw = '';
    state.answerRenderedAt = 0;
  }

  /** 把一段思考文本压缩为单行简洁预览，方便在统一「过程」容器里快速扫读。 */
  function summarizeReasoningLine(raw) {
    const clean = String(raw || '')
      .replace(/\s+/g, ' ')
      .replace(/^[#>*\-\s]+/, '')
      .trim();
    if (!clean) return '思考中…';
    return clean.length > 72 ? clean.slice(0, 72) + '…' : clean;
  }

  // ---- 思考 + 工具统一时间线（每轮仅一个可折叠容器，避免多轮思考卡片垂直堆叠） ----
  function ensureReasoning() {
    if (state.reasoningStepEl) return;
    ensureActivity();
    ensureActivityTimer();
    const row = el('div', 'tool-row step-thought running');
    const line = el('div', 'tool-line');
    line.appendChild(el('span', 'tool-name thought', '思考'));
    const preview = el('span', 'tool-detail step-preview', '思考中…');
    line.appendChild(preview);
    const dur = el('span', 'tool-dur', '思考中');
    line.appendChild(dur);
    const body = el('div', 'tool-body');
    const pre = el('pre', 'code-block reasoning-body', '');
    body.appendChild(pre);
    row.appendChild(line);
    row.appendChild(body);
    row.addEventListener('click', () => row.classList.toggle('open'));
    state.activityList.appendChild(row);

    state.reasoningRaw = '';
    state.reasoningStartedAt = Date.now();
    state.activityThinking = true;
    state.reasoningStepEl = row;
    state.reasoningStepPreview = preview;
    state.reasoningStepBody = pre;
    state.reasoningStepDur = dur;
    state.reasoningTimer = setInterval(() => {
      if (state.reasoningStepDur) {
        state.reasoningStepDur.textContent =
          '思考中 ' + fmtDuration(Date.now() - state.reasoningStartedAt);
      }
    }, 1000);
    state.reasoningBatcher = createBatcher((text) => {
      state.reasoningRaw += text;
      if (state.reasoningStepBody) state.reasoningStepBody.textContent = state.reasoningRaw;
      if (state.reasoningStepPreview) {
        state.reasoningStepPreview.textContent = summarizeReasoningLine(state.reasoningRaw);
      }
      if (state.activityEl && !state.activityEl.classList.contains('collapsed')) {
        scrollBottom();
      }
    });
    updateActivityMeta();
    scrollBottom();
  }

  function appendReasoning(delta) {
    ensureReasoning();
    state.reasoningBatcher.append(delta);
  }

  function finishReasoning() {
    if (state.reasoningBatcher) state.reasoningBatcher.flush();
    if (state.reasoningTimer) {
      clearInterval(state.reasoningTimer);
      state.reasoningTimer = null;
    }
    state.activityThinking = false;
    if (state.reasoningStepEl) {
      state.reasoningStepEl.classList.remove('running');
      state.reasoningStepEl.classList.add('ok');
      if (state.reasoningStepPreview) {
        state.reasoningStepPreview.textContent = summarizeReasoningLine(state.reasoningRaw);
      }
      if (state.reasoningStepDur) {
        state.reasoningStepDur.textContent =
          '已思考 ' + fmtDuration(Math.max(1, Date.now() - state.reasoningStartedAt));
      }
    }
    state.reasoningStepEl = null;
    state.reasoningStepPreview = null;
    state.reasoningStepBody = null;
    state.reasoningStepDur = null;
    state.reasoningBatcher = null;
    state.reasoningRaw = '';
    updateActivityMeta();
  }

  // ---- 过程：把工具调用聚合成一条时间线，默认折叠，点开才看输入/输出
  //
  // 为什么默认折叠：工具调用属于"过程"，而回答才是用户要的结论。展开状态下列表会把结论
  // 一路挤出视野（实测一轮十来步就要滚好几屏），与"回答是主角"的层级正好相反。
  // 折叠后头部仍持续显示「N 步 · 耗时 · N 失败」，既有进度反馈，也不占版面。
  function ensureActivity() {
    if (state.activityEl) return;
    state.activityEl = el('section', 'activity collapsed');
    const head = el('div', 'activity-head');
    head.appendChild(el('span', 'chev', '▾'));
    state.activityTitle = el('b', 'activity-title', '过程');
    head.appendChild(state.activityTitle);
    state.activityMeta = el('span', 'activity-meta', '执行中…');
    head.appendChild(state.activityMeta);
    head.addEventListener('click', () => state.activityEl.classList.toggle('collapsed'));
    state.activityList = el('div', 'activity-list');
    state.activityEl.appendChild(head);
    state.activityEl.appendChild(state.activityList);
    state.activityStartedAt = Date.now();
    state.activitySteps = 0;
    state.activityFailures = 0;
    ensureActivityTimer();
    addMessage(state.activityEl);
  }

  function ensureActivityTimer() {
    if (state.activityTimer) return;
    state.activityTimer = setInterval(updateActivityMeta, 1000);
  }

  function stopActivityTimer() {
    if (state.activityTimer) {
      clearInterval(state.activityTimer);
      state.activityTimer = null;
    }
  }

  function updateActivityMeta() {
    if (!state.activityMeta) return;
    const elapsed = fmtDuration(Math.max(1, Date.now() - state.activityStartedAt));
    if (
      state.activitySteps === 0 &&
      (state.activityThinking || state.activityList?.children.length)
    ) {
      state.activityMeta.textContent = (state.activityThinking ? '思考中… ' : '已思考 ') + elapsed;
      state.activityMeta.className = 'activity-meta';
      return;
    }
    state.activityMeta.textContent =
      (state.activityThinking ? '思考中 · ' : '') +
      state.activitySteps +
      ' 步 · ' +
      elapsed +
      (state.activityFailures ? ' · ' + state.activityFailures + ' 失败' : '');
    state.activityMeta.className = 'activity-meta' + (state.activityFailures ? ' err' : '');
  }

  function describeToolInput(input) {
    const i = input || {};
    const direct = ['path', 'command', 'pattern', 'query', 'file'];
    for (const k of direct) {
      if (typeof i[k] === 'string' && i[k]) return i[k];
    }
    const first = Object.values(i).find((v) => typeof v === 'string' && v);
    return first || '';
  }

  /** 将内部工具名与入参压成「动作 + 目标」短行，方便用户在折叠面板里一眼看清每步干了什么。 */
  function formatToolStep(tool, input) {
    const i = input || {};
    switch (tool) {
      case 'read_file': {
        const p = typeof i.path === 'string' ? i.path : '';
        const range =
          typeof i.startLine === 'number' && typeof i.endLine === 'number'
            ? `:${i.startLine}-${i.endLine}`
            : typeof i.startLine === 'number'
              ? `:${i.startLine}`
              : '';
        return { action: '读取', detail: p + range };
      }
      case 'write_file':
        return { action: '写入', detail: typeof i.path === 'string' ? i.path : '' };
      case 'apply_patch':
        return { action: '修改', detail: typeof i.path === 'string' ? i.path : '' };
      case 'bash_execute':
        return {
          action: '命令',
          detail: typeof i.command === 'string' ? i.command.replace(/\s+/g, ' ').trim() : '',
        };
      case 'grep_search': {
        const pat = typeof i.pattern === 'string' ? i.pattern : '';
        const p = typeof i.path === 'string' && i.path ? ` · ${i.path}` : '';
        return { action: '搜索', detail: pat + p };
      }
      case 'glob_files':
      case 'list_dir':
        return {
          action: '浏览',
          detail:
            (typeof i.pattern === 'string' && i.pattern) ||
            (typeof i.path === 'string' && i.path) ||
            '.',
        };
      case 'repo_map':
        return { action: '索引', detail: (typeof i.path === 'string' && i.path) || '工作区' };
      case 'memory_write':
      case 'memory_read':
        return { action: '记忆', detail: describeToolInput(i) };
      case 'todo_write':
        return {
          action: '清单',
          detail: Array.isArray(i.todos) ? `${i.todos.length} 项任务` : describeToolInput(i),
        };
      case 'subagent':
      case 'subagent_research':
      case 'spawn_subagent':
        return {
          action: '子代理',
          detail: (typeof i.task === 'string' && i.task) || describeToolInput(i),
        };
      case 'verify':
      case 'run_verify':
      case 'verify_checks':
        return {
          action: '验证',
          detail: (typeof i.command === 'string' && i.command) || describeToolInput(i),
        };
      default:
        return { action: tool, detail: describeToolInput(i) };
    }
  }

  function addToolRow(tool, input) {
    finishReasoning();
    ensureActivity();
    ensureActivityTimer(); // 同一轮里可能"回答 → 再调工具"，计时器要重新跑起来
    const { action, detail } = formatToolStep(tool, input);
    const row = el('div', 'tool-row running');
    const line = el('div', 'tool-line');
    const nameEl = el('code', 'tool-name', action);
    nameEl.dataset.tool = tool;
    nameEl.title = tool;
    line.appendChild(nameEl);
    const detailEl = el('span', 'tool-detail', detail);
    if (detail) detailEl.title = detail;
    line.appendChild(detailEl);
    const dur = el('span', 'tool-dur', '执行中');
    line.appendChild(dur);
    const body = el('div', 'tool-body');
    body.appendChild(el('pre', 'code-block', tool + '\n' + JSON.stringify(input ?? {}, null, 2)));
    row.appendChild(line);
    row.appendChild(body);
    row.addEventListener('click', () => row.classList.toggle('open'));
    state.activityList.appendChild(row);
    state.activitySteps += 1;
    updateActivityMeta();
    const queue = state.toolRows.get(tool) || [];
    queue.push({ row, line, body, dur, startedAt: Date.now() });
    state.toolRows.set(tool, queue);
    scrollBottom();
  }

  const MAX_STREAM_OUT_CHARS = 4000;

  function findActiveToolEntry(toolName) {
    if (toolName) {
      const q = state.toolRows.get(toolName);
      if (q && q.length > 0) return q[q.length - 1];
    }
    const bashQ = state.toolRows.get('bash_execute');
    if (bashQ && bashQ.length > 0) return bashQ[bashQ.length - 1];
    let latest = null;
    for (const q of state.toolRows.values()) {
      if (q && q.length > 0) latest = q[q.length - 1];
    }
    return latest;
  }

  function appendToolOutputDelta(params) {
    const delta = params && typeof params.delta === 'string' ? params.delta : '';
    if (!delta) return;
    const toolName = params && typeof params.tool === 'string' ? params.tool : '';
    const entry = findActiveToolEntry(toolName);
    if (!entry) return;
    if (!entry.streamOut) {
      const pre = el('pre', 'step-stream-out', '');
      pre.addEventListener('click', (e) => e.stopPropagation());
      entry.row.insertBefore(pre, entry.body);
      entry.streamOut = pre;
    }
    const next = (entry.streamOut.textContent || '') + delta;
    entry.streamOut.textContent =
      next.length > MAX_STREAM_OUT_CHARS ? next.slice(-MAX_STREAM_OUT_CHARS) : next;
    entry.streamOut.scrollTop = entry.streamOut.scrollHeight;
    if (state.activityEl && !state.activityEl.classList.contains('collapsed')) {
      scrollBottom();
    }
  }

  function updateToolRow(tool, executed) {
    const queue = state.toolRows.get(tool);
    if (!queue || queue.length === 0) return;
    const entry = queue.shift();
    if (queue.length === 0) state.toolRows.delete(tool);
    if (!entry) return;
    const ms =
      typeof executed.durationMs === 'number' ? executed.durationMs : Date.now() - entry.startedAt;
    entry.row.classList.remove('running');
    entry.row.classList.add(executed.ok ? 'ok' : 'failed');
    entry.dur.textContent = fmtDuration(ms);
    entry.body.appendChild(el('pre', 'code-block', executed.output ?? '(无输出)'));
    if (!executed.ok) {
      // 失败**不**自动展开正文：一轮里连错几次（例如搜索无结果被反复重试）时，自动展开会
      // 瞬间把结论顶出好几屏。改为行内标注 + 头部计数透出，要追细节用户自己点开。
      state.activityFailures += 1;
      entry.dur.classList.add('err');
      entry.line.appendChild(el('span', 'badge err', '失败'));
    }
    updateActivityMeta();
    scrollBottom();
  }

  function resetTurn() {
    // 先收尾上一轮，且必须**放在第一行**。
    finishAssistant();
    finishReasoning();
    stopActivityTimer();
    state.activityEl = null;
    state.activityList = null;
    state.activityTitle = null;
    state.activityMeta = null;
    state.activitySteps = 0;
    state.activityThinking = false;
    state.activityFailures = 0;
    state.toolRows.clear();
  }

  // -------------------------------------------------------------------------
  // 迹线（会话级审计信息，独立于消息流）
  // -------------------------------------------------------------------------

  /**
   * P2-8：把轨迹的**结构化字段**压成行尾一段紧凑徽标。
   *
   * 为什么不把它们拼进 `detail`：`detail` 是给人读的原始记录（含命令原文），
   * 而徽标要能被扫读、能对齐、能按等级着色。两者混在一段文本里就都做不到了。
   * 无结构化字段时返回空串，调用方不追加节点 —— 旧记录（无这些字段）渲染结果与之前一致。
   */
  function trajMetaText(t) {
    const bits = [];
    if (t.ok === false) bits.push('⚠ 失败' + (t.errorKind ? '（' + t.errorKind + '）' : ''));
    if (typeof t.durationMs === 'number' && t.durationMs > 0) bits.push(fmtDuration(t.durationMs));
    if (t.tokens && typeof t.tokens.total === 'number') {
      bits.push((t.tokens.estimated ? '≈' : '') + t.tokens.total + ' tok');
    }
    return bits.join(' · ');
  }

  /** 拼接连续的 reasoning 分片（兼容旧会话日志或逐 token 推送的第三方端点）。 */
  function joinReasoningText(prev, next) {
    if (!prev) return next;
    if (!next) return prev;
    if (/[\s/._\-:([{]$/.test(prev) || /^[\s.,;:!?/)\]}.]/.test(next)) return prev + next;
    if (/[\u4e00-\u9fff]$/.test(prev) && /^[\u4e00-\u9fff]/.test(next)) return prev + next;
    return prev + ' ' + next;
  }

  /**
   * 迹线是审计信息、不是对话内容，所以不主动弹面板打断阅读：
   * 只在顶栏按钮上亮出计数，用户想看时自己点开。
   */
  function addTrajectory(t) {
    const meta = trajMetaText(t);
    // 客户端兜底合并连续 reasoning 碎片：旧日志或外部 daemon 逐词推 reasoning 时，
    // 合并到同一行，避免抽屉被拆出几百行滚动条。
    if (t.kind === 'reasoning' && !meta && state.lastTrajReasoning) {
      const next = joinReasoningText(state.lastTrajReasoning.raw, String(t.detail || ''));
      state.lastTrajReasoning.raw = next;
      state.lastTrajReasoning.detailEl.textContent =
        next.length > 600 ? next.slice(0, 600) + '…' : next;
      return;
    }

    state.trajCount += 1;
    // 留一份原始记录给会话结束时的用量聚合（渲染成一行文字后结构化字段就没了）
    state.usageRecords.push(t);
    btnTrajectory.hidden = false;
    trajBadge.textContent = String(state.trajCount);
    trajCountEl.textContent = state.trajCount + ' 步';
    const line = el('div', 'traj-line');
    line.appendChild(el('span', 'traj-step', '#' + t.step));
    const kindLabel = t.kind === 'subagent' ? '子代理' : t.kind === 'verify' ? '验证' : t.kind;
    const kindEl = el('span', 'traj-kind', kindLabel);
    kindEl.dataset.kind = t.kind;
    if (kindLabel !== t.kind) kindEl.title = t.kind;
    line.appendChild(kindEl);
    const rawDetail = String(t.detail || '');
    const detailEl = el(
      'span',
      'traj-detail',
      rawDetail.length > 600 ? rawDetail.slice(0, 600) + '…' : rawDetail,
    );
    line.appendChild(detailEl);
    if (meta) {
      line.appendChild(el('span', 'traj-meta' + (t.ok === false ? ' is-fail' : ''), meta));
      state.lastTrajReasoning = null;
    } else if (t.kind === 'reasoning') {
      state.lastTrajReasoning = { detailEl, raw: rawDetail };
    } else {
      state.lastTrajReasoning = null;
    }
    line.addEventListener('click', () => line.classList.toggle('expanded'));
    trajectoryEl.appendChild(line);
  }

  // -------------------------------------------------------------------------
  // 本场用量与过程质量（P2 成本面板）
  // -------------------------------------------------------------------------

  /**
   * 会话结束时把迹线聚合成本场汇总：状态行一枚 chip + 迹线抽屉顶部一块明细。
   *
   * 三处刻意的取舍：
   *  · **只在结束时算**：会话进行中累计值一直在涨，常驻显示就是跳动噪音；
   *    「这一场花了多少」是复盘信息，不是进度条。
   *  · **没有模型调用就整块隐藏**：mock 会话没有真实 token 消耗，显示 `0 tok` 是
   *    一个错的结论（看起来像"没花钱"，实际是"没测到"）。
   *  · **估算必须写在脸上**：`≈` 前缀 + 一行说明。本地估算是按字符数推算的，
   *    拿它去和账单对账会得出"被多收了"的错误印象。
   */
  function renderUsage() {
    const s = summarizeTrajectory(state.usageRecords);
    if (s.calls === 0) {
      usageSummaryEl.hidden = true;
      usageSummaryEl.textContent = '';
      api.setUsageChip(null);
      return;
    }

    const approx = s.estimated ? '≈' : '';
    const rows = [];

    rows.push(['用量', `${approx}${formatTokens(s.total)} token · ${s.calls} 次调用`]);

    if (s.tools.calls > 0) {
      const bits = [`${s.tools.calls} 次`];
      if (s.tools.failures > 0) bits.push(`${s.tools.failures} 失败`);
      // avgMs 为 null 表示没有一条工具记录带耗时 —— 不写「平均 0ms」
      if (s.tools.avgMs !== null) bits.push(`平均 ${fmtDuration(s.tools.avgMs)}`);
      rows.push(['工具', bits.join(' · ')]);
    }

    if (s.approvals.requested > 0) {
      const bits = [`${s.approvals.requested} 请求`];
      if (s.approvals.denied > 0) bits.push(`${s.approvals.denied} 拒绝`);
      rows.push(['审批', bits.join(' · ')]);
    }

    if (s.errorKinds.length > 0) {
      rows.push(['失败分类', s.errorKinds.map((e) => `${e.kind} ×${e.count}`).join(' · ')]);
    }

    usageSummaryEl.textContent = '';
    for (const [key, val] of rows) {
      const row = el('div', 'usage-row');
      row.appendChild(el('span', 'usage-key', key));
      row.appendChild(el('span', 'usage-val', val));
      usageSummaryEl.appendChild(row);
    }
    usageSummaryEl.appendChild(
      el(
        'div',
        'usage-note',
        s.estimated
          ? 'token 为本机按字符数估算，不是账单；仅供比较不同会话的量级。'
          : 'token 由上游返回的 usage 统计，非本机估算。',
      ),
    );
    usageSummaryEl.hidden = false;
    const cachedTokens =
      'cached' in s && typeof s.cached === 'number'
        ? s.cached
        : state.usageRecords.reduce((sum, r) => {
            const c = r && r.tokens && r.tokens.cached;
            return sum + (typeof c === 'number' && Number.isFinite(c) && c > 0 ? c : 0);
          }, 0);
    api.setUsageChip({ ...s, cached: cachedTokens });
  }

  // -------------------------------------------------------------------------
  // 会话级清空（只负责"消息面"：消息区 / 迹线 / 工具行 / 三组流状态）
  // -------------------------------------------------------------------------
  /**
   * 清空消息区与随会话作废的流状态。挂起卡片归 cards 管，暂存图片归 composer 管 ——
   * 由事件桥 clearMessages() 按原顺序依次调用，避免任一处漏清。
   */
  function clearMessagesView() {
    messagesEl.textContent = '';
    ctx.syncEmptyState();
    trajectoryEl.textContent = '';
    trajectoryBox.hidden = true;
    state.trajCount = 0;
    state.lastTrajReasoning = null;
    state.usageRecords = [];
    trajCountEl.textContent = '';
    trajBadge.textContent = '';
    btnTrajectory.hidden = true;
    usageSummaryEl.textContent = '';
    usageSummaryEl.hidden = true;
    // 用量属于"这一场"，换会话就作废：chip 留着会把上一场的数字挂在新会话上
    api.setUsageChip(null);
    state.toolRows.clear();
    if (state.reasoningBatcher) state.reasoningBatcher.reset();
    if (state.answerBatcher) state.answerBatcher.reset();
    cancelAnswerRender();
    if (state.reasoningTimer) clearInterval(state.reasoningTimer);
    state.reasoningTimer = null;
    state.reasoningStepEl = null;
    state.reasoningStepPreview = null;
    state.reasoningStepBody = null;
    state.reasoningStepDur = null;
    state.reasoningRaw = '';
    state.reasoningBatcher = null;
    state.answerEl = null;
    state.answerBody = null;
    state.answerBatcher = null;
    state.answerRaw = '';
    state.answerRenderedAt = 0;
    stopActivityTimer();
    state.activityEl = null;
    state.activityList = null;
    state.activityTitle = null;
    state.activityMeta = null;
    state.activitySteps = 0;
    state.activityThinking = false;
    state.activityFailures = 0;
  }

  // -------------------------------------------------------------------------
  // 任务进度清单条（#wb-todo-bar）与子代理轻量状态徽标（VS Code 侧边栏双端对齐）
  // -------------------------------------------------------------------------
  const VALID_TODO_STATUSES = new Set(['pending', 'in_progress', 'completed', 'cancelled']);
  /** @type {Array<{ id: string; content: string; status: string }>} */
  let todoItems = [];
  /** @type {Map<string, { task: string; focusPath?: string }>} */
  const activeSubagents = new Map();

  /** @param {unknown} raw */
  function normalizeTodoStatus(raw) {
    return typeof raw === 'string' && VALID_TODO_STATUSES.has(raw) ? raw : 'pending';
  }

  /** @param {string} status */
  function todoStatusMeta(status) {
    switch (status) {
      case 'completed':
        return { marker: '✓', label: '已完成' };
      case 'in_progress':
        return { marker: '●', label: '进行中' };
      case 'cancelled':
        return { marker: '×', label: '已取消' };
      default:
        return { marker: '○', label: '待办' };
    }
  }

  /** @param {boolean} expanded */
  function setTodoBarExpanded(expanded) {
    const bar = document.getElementById('wb-todo-bar');
    const listEl = document.getElementById('wb-todo-list');
    const toggleBtn = document.getElementById('wb-todo-toggle');
    if (bar) bar.classList.toggle('expanded', expanded);
    if (listEl) listEl.hidden = !expanded;
    if (toggleBtn) toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  }

  function bindTodoToggle() {
    // 独立 Web 工作台（含 #wb-shell）由 workbenchPanels.js 接管交互，避免重复绑定点击事件
    if (document.getElementById('wb-shell')) return;
    const toggleBtn = document.getElementById('wb-todo-toggle');
    const listEl = document.getElementById('wb-todo-list');
    if (!toggleBtn || !listEl || toggleBtn.dataset.bound === '1') return;
    toggleBtn.dataset.bound = '1';
    toggleBtn.addEventListener('click', () => {
      setTodoBarExpanded(listEl.hidden);
    });
  }

  function syncTodoBarVisibility() {
    const bar = document.getElementById('wb-todo-bar');
    if (!bar) return;
    if (todoItems.length === 0 && activeSubagents.size === 0) {
      bar.hidden = true;
      setTodoBarExpanded(false);
    } else {
      bar.hidden = false;
    }
  }

  /**
   * 渲染输入框上方的紧凑任务进度清单条（`#wb-todo-bar`）。
   * 若 `todos` 为空且无活跃子代理，自动隐藏并复位折叠态。
   *
   * @param {Array<{ id?: string; content?: string; status?: string }> | null | undefined} todos
   */
  function renderTodoBar(todos) {
    const bar = document.getElementById('wb-todo-bar');
    if (!bar) return;
    bindTodoToggle();

    const summaryEl =
      document.getElementById('wb-todo-summary') || document.getElementById('wb-todo-progress');
    const activeEl =
      document.getElementById('wb-todo-active') || document.getElementById('wb-todo-current');
    const listEl = document.getElementById('wb-todo-list');

    todoItems = Array.isArray(todos)
      ? todos
          .filter((item) => item && typeof item === 'object')
          .map((item, idx) => ({
            id: typeof item.id === 'string' && item.id ? item.id : `todo-${idx + 1}`,
            content: typeof item.content === 'string' ? item.content.trim() : '',
            status: normalizeTodoStatus(item.status),
          }))
          .filter((item) => item.content.length > 0)
      : [];

    if (todoItems.length === 0) {
      if (summaryEl) summaryEl.textContent = '任务进度 0/0';
      if (activeEl) {
        activeEl.textContent = '';
        activeEl.title = '';
      }
      if (listEl) listEl.textContent = '';
      syncTodoBarVisibility();
      return;
    }

    const completedCount = todoItems.filter((item) => item.status === 'completed').length;
    const activeItem = todoItems.find((item) => item.status === 'in_progress');
    const pendingItem = todoItems.find((item) => item.status === 'pending');

    if (summaryEl) {
      summaryEl.textContent = `任务进度 ${completedCount}/${todoItems.length}`;
    }
    if (activeEl) {
      const headline = activeItem
        ? activeItem.content
        : completedCount === todoItems.length
          ? '全部完成'
          : pendingItem
            ? pendingItem.content
            : '';
      activeEl.textContent = headline;
      activeEl.title = headline;
    }

    if (listEl) {
      listEl.textContent = '';
      for (const item of todoItems) {
        const row = document.createElement('div');
        row.className = 'wb-todo-item';
        row.setAttribute('role', 'listitem');
        row.dataset.status = item.status;
        row.dataset.todoId = item.id;

        const meta = todoStatusMeta(item.status);
        const markerEl = document.createElement('span');
        markerEl.className = 'wb-todo-marker';
        markerEl.setAttribute('aria-hidden', 'true');
        markerEl.textContent = meta.marker;

        const textEl = document.createElement('span');
        textEl.className = 'wb-todo-text';
        textEl.textContent = item.content;
        textEl.title = item.content;

        const statusEl = document.createElement('span');
        statusEl.className = 'wb-todo-status';
        statusEl.textContent = meta.label;

        row.appendChild(markerEl);
        row.appendChild(textEl);
        row.appendChild(statusEl);
        listEl.appendChild(row);
      }
    }

    syncTodoBarVisibility();
  }

  function renderSubagentBadge() {
    const badge =
      document.getElementById('wb-subagent-badge') || document.getElementById('wb-todo-subagent');
    if (badge) {
      if (activeSubagents.size === 0) {
        badge.hidden = true;
        badge.textContent = '';
        badge.title = '';
      } else {
        const entries = Array.from(activeSubagents.values());
        const latest = entries[entries.length - 1];
        const taskText = latest && latest.task ? latest.task.trim() : '调研中';
        const shortTask = taskText.length > 20 ? `${taskText.slice(0, 20)}…` : taskText;
        const countSuffix = activeSubagents.size > 1 ? ` (${activeSubagents.size})` : '';
        badge.textContent = `子代理: ${shortTask}${countSuffix}`;
        badge.title = latest && latest.focusPath ? `${taskText} (${latest.focusPath})` : taskText;
        badge.hidden = false;
      }
    }
    syncTodoBarVisibility();
  }

  /**
   * 响应子代理生命周期事件（`subagent.started` / `subagent.ended` / `subagent.reset`）。
   * 仅在非 Web 工作台环境且存在 `#wb-todo-bar` 时更新侧边栏徽标。
   *
   * @param {string} method
   * @param {Record<string, any> | null | undefined} params
   */
  function handleSubagentStatus(method, params) {
    if (document.getElementById('wb-shell')) return;
    if (!document.getElementById('wb-todo-bar')) return;
    bindTodoToggle();

    const p = params && typeof params === 'object' ? params : {};
    if (method === 'subagent.started') {
      const id =
        typeof p.subagentId === 'string' && p.subagentId
          ? p.subagentId
          : `subagent-${activeSubagents.size + 1}`;
      const task = typeof p.task === 'string' ? p.task : '';
      const focusPath = typeof p.focusPath === 'string' ? p.focusPath : undefined;
      activeSubagents.set(id, { task, focusPath });
      renderSubagentBadge();
    } else if (method === 'subagent.ended') {
      const id = typeof p.subagentId === 'string' ? p.subagentId : '';
      if (id) {
        activeSubagents.delete(id);
      } else {
        activeSubagents.clear();
      }
      renderSubagentBadge();
    } else if (method === 'subagent.reset') {
      activeSubagents.clear();
      renderSubagentBadge();
    }
  }

  bindTodoToggle();

  return {
    addSystem,
    addError,
    addUser,
    addAssistantHtml,
    appendAssistant,
    appendReasoning,
    finishAssistant,
    finishReasoning,
    resetTurn,
    addToolRow,
    appendToolOutputDelta,
    updateToolRow,
    addTrajectory,
    renderUsage,
    clearMessagesView,
    renderTodoBar,
    handleSubagentStatus,
  };
}
