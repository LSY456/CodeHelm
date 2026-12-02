/**
 * 输入区与图片附件（批次 8 从 media/webview.js 抽出）。
 *
 * 三条图片输入路径（粘贴 / 拖放 / 选择文件）最终都汇到 stageImageFiles()：
 * 一处实现、一处限额、一处降采样。粘贴截图的用法最常见，因此它是默认入口 ——
 * 输入框的 placeholder 与按钮 title 都明说了这件事。
 *
 * 图片相关状态（暂存 / 已发缩略图 / 在途 clientId）也归本模块，`addUser` 渲染回显 chip 时
 * 通过 `state.sentImagePreviews` 读缩略图（同一个共享 state 对象，见 panelCore.js 的说明）。
 */
import {
  IMAGE_MIME_TYPES,
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_BYTES,
} from '../../shared/protocol.ts';
import {
  MAX_MENTIONS_PER_MESSAGE,
  extractMentionTrigger,
  stripMentionTrigger,
} from '../mentionSupport.ts';
import { extractSlashTrigger, filterSlashCommands, parseSlashInput } from './slashCommands.js';

/**
 * 处理前的源文件上限。它**不是**协议限额，只是"别把一张 80MB 的原图读进内存再解码"的护栏；
 * 真正的限额判定在 sanitizeImageAttachments（扩展与 daemon 各做一次，见 shared/imageAttachment.ts）。
 */
const MAX_SOURCE_IMAGE_BYTES = 20 * 1024 * 1024;
/**
 * 降采样目标长边。1568 是 Anthropic 的处理上限 —— 比它更大的图上游会自己缩掉，
 * 我们先付一份 base64、再让上游丢一半像素，等于白花 token；先缩到同一尺寸，
 * 代价与结果都可预期。OpenAI 兼容端没有公开上限，按同一尺寸处理不会有坏处。
 */
const IMAGE_LONG_EDGE = 1568;
/** 缩略图长边。缩略图要长期留在 DOM 里，所以单独做小一份（原图会随消息一直驻留）。 */
const PREVIEW_LONG_EDGE = 240;

export function createComposer(ctx) {
  const { el, $, vscode, dom, state, api } = ctx;
  const {
    inputEl,
    btnModeMenu,
    modeLabelEl,
    modePopover,
    btnWorktreeMode,
    composerHint,
    mentionMenu,
    slashMenu,
    mentionStaging,
  } = dom;

  // -------------------------------------------------------------------------
  // 图片附件（P2-4）
  // -------------------------------------------------------------------------

  /** base64 长度 → 原始字节数（每 4 字符 3 字节，减去补齐符）。 */
  function bytesOfBase64(b64) {
    const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
    return Math.floor((b64.length * 3) / 4) - pad;
  }

  /** data URL 里逗号之后的部分就是 base64 本体。 */
  function base64Of(dataUrl) {
    const at = dataUrl.indexOf(',');
    return at >= 0 ? dataUrl.slice(at + 1) : '';
  }

  /**
   * 本环境能不能真的做图像处理（解码 + canvas 缩放）。
   *
   * jsdom（面板契约测试 / UI 预览）里 canvas 是空壳、图片也永远不会触发 onload ——
   * 与其在那里等一个永不到来的回调（测试会挂住），不如先认出来，直接走"原样发送"。
   */
  function canProcessImages() {
    // 取 window.navigator 而不是裸 navigator：预览脚本在 Node 里搭建 jsdom 环境，
    // 那里的裸 navigator 是 Node 自己的（userAgent 不含 jsdom），只有 window 上那份才说得准。
    const ua =
      (typeof window !== 'undefined' && window.navigator && window.navigator.userAgent) || '';
    if (/jsdom/i.test(ua)) return false;
    return typeof Image !== 'undefined';
  }

  function readAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.readAsDataURL(file);
    });
  }

  function decodeImage(dataUrl) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }

  /** 等比缩放到长边 ≤ longEdge 并重新编码；无法处理（canvas 不可用 / 尺寸未知）时返回 null。 */
  function drawScaled(img, longEdge, mimeType, quality) {
    const srcW = img.naturalWidth || img.width || 0;
    const srcH = img.naturalHeight || img.height || 0;
    if (!srcW || !srcH) return null;
    try {
      const scale = Math.min(1, longEdge / Math.max(srcW, srcH));
      const w = Math.max(1, Math.round(srcW * scale));
      const h = Math.max(1, Math.round(srcH * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const c = canvas.getContext('2d');
      if (!c) return null;
      c.drawImage(img, 0, 0, w, h);
      const url = canvas.toDataURL(mimeType, quality);
      return url && url.startsWith('data:') ? url : null;
    } catch {
      return null;
    }
  }

  /**
   * 把一个 File 加工并暂存。返回 null 表示成功，否则返回给用户看的原因。
   *
   * 用"返回原因"而不是抛异常：多张图里某一张不合格时，剩下的仍应照常暂存，
   * 用户需要知道的只是"哪一张、为什么"，而不是整批失败。
   */
  async function stageImageFile(file) {
    if (state.stagedImages.length >= MAX_IMAGES_PER_MESSAGE) {
      return `最多只能附加 ${MAX_IMAGES_PER_MESSAGE} 张图片`;
    }
    const mimeType = String(file.type || '').toLowerCase();
    // IMAGE_MIME_TYPES 是字面量元组，它的 includes 只接受那四个字面量；而这里的值来自运行时
    // 的 File.type，是普通 string。按 readonly string[] 的视角判断才符合实际用法。
    if (!(/** @type {readonly string[]} */ (IMAGE_MIME_TYPES).includes(mimeType))) {
      return `不支持的图片格式：${file.name || mimeType || '未知'}（仅支持 ${IMAGE_MIME_TYPES.join(' / ')}）`;
    }
    if (file.size > MAX_SOURCE_IMAGE_BYTES) {
      return `${file.name || '图片'} 过大（${(file.size / 1048576).toFixed(1)} MB）`;
    }

    let originalUrl;
    try {
      originalUrl = await readAsDataUrl(file);
    } catch (err) {
      return `${file.name || '图片'} 读取失败：${err instanceof Error ? err.message : String(err)}`;
    }

    // 默认原样发送；下面能缩才缩。
    let outUrl = originalUrl;
    let previewUrl = null;
    if (canProcessImages()) {
      const img = await decodeImage(originalUrl);
      if (img && mimeType !== 'image/gif') {
        // GIF 一动就丢了动画 —— 宁可原样发（大一点），也不要把动图缩成一张静帧。
        const originalBytes = bytesOfBase64(base64Of(originalUrl));
        const longEdge = Math.max(img.naturalWidth || 0, img.naturalHeight || 0);
        const scaled =
          longEdge > IMAGE_LONG_EDGE || originalBytes > MAX_IMAGE_BYTES
            ? drawScaled(
                img,
                IMAGE_LONG_EDGE,
                mimeType,
                mimeType === 'image/jpeg' ? 0.85 : undefined,
              )
            : null;
        // 只在**确实变小**时才采用：小图重编码后可能反而更大（PNG 尤其），那就白折腾一趟。
        if (scaled && bytesOfBase64(base64Of(scaled)) < originalBytes) outUrl = scaled;
      }
      if (img) previewUrl = drawScaled(img, PREVIEW_LONG_EDGE, 'image/png', undefined);
    }

    const dataBase64 = base64Of(outUrl);
    state.stagedImages.push({
      id: 'img' + ++state.imageSeq + '_' + Date.now(),
      name: file.name || '粘贴的图片',
      mimeType,
      dataBase64,
      sizeBytes: bytesOfBase64(dataBase64),
      // 缩略图取不到就退回原图：宁可多占一点内存，也不能让用户看不到自己附了什么。
      previewUrl: previewUrl || outUrl,
    });
    return null;
  }

  /** 批量暂存：逐个报告失败原因，成功的照常进去。 */
  async function stageImageFiles(files) {
    const problems = [];
    for (const f of Array.from(files || [])) {
      const reason = await stageImageFile(f);
      if (reason) problems.push(reason);
    }
    renderStaging();
    if (problems.length) showComposerNotice(problems.join('；'));
  }

  function showComposerNotice(text) {
    const notice = $('composer-notice');
    if (!notice) return;
    notice.textContent = text;
    notice.hidden = false;
    if (state.noticeTimer) clearTimeout(state.noticeTimer);
    // 自动消失，但**不自动清空暂存**：提示说的是"哪张没进去"，用户要据此决定是删是换。
    state.noticeTimer = setTimeout(() => {
      notice.hidden = true;
      notice.textContent = '';
    }, 8000);
  }

  function renderStaging() {
    const box = $('image-staging');
    if (!box) return;
    box.textContent = '';
    box.hidden = state.stagedImages.length === 0;
    for (const img of state.stagedImages) {
      const thumb = el('div', 'image-thumb');
      const pic = document.createElement('img');
      pic.src = img.previewUrl; // data: URL —— CSP 的 img-src data: 已放行
      pic.alt = img.name;
      const sizeText =
        img.sizeBytes >= 1024 ? `${(img.sizeBytes / 1024).toFixed(0)} KB` : `${img.sizeBytes} B`;
      pic.title = `${img.name}（${sizeText}）`;
      const del = el('button', 'image-remove', '×');
      del.type = 'button';
      del.title = '移除这张图片';
      del.setAttribute('aria-label', `移除 ${img.name}`);
      del.addEventListener('click', () => removeStagedImage(img.id));
      thumb.append(pic, del);
      box.appendChild(thumb);
    }
  }

  function removeStagedImage(id) {
    const at = state.stagedImages.findIndex((i) => i.id === id);
    if (at >= 0) state.stagedImages.splice(at, 1);
    renderStaging();
  }

  function clearStagedImages() {
    if (state.stagedImages.length) {
      state.stagedImages.length = 0;
      renderStaging();
    }
    state.inFlightImageIds = [];
  }

  /** 装发送载荷（不含预览：缩略图留在面板本地，不回传扩展）。 */
  function collectStagedImages() {
    state.inFlightImageIds = state.stagedImages.map((i) => i.id);
    return state.stagedImages.map((i) => ({
      clientId: i.id,
      name: i.name,
      mimeType: i.mimeType,
      dataBase64: i.dataBase64,
      sizeBytes: i.sizeBytes,
    }));
  }

  /**
   * 扩展确认收到这条消息（user.message 回显）后才提交暂存。
   *
   * 顺序很关键：如果"点发送"就清空，扩展一旦拒绝（图片超标）用户就得重新粘一遍，
   * 而那张图往往正是问题本身。所以**等到回显**再清，失败时暂存还在。
   */
  function commitStagedImages() {
    const ids = state.inFlightImageIds;
    state.inFlightImageIds = [];
    if (ids.length === 0) return;
    const remainPreviews = [];
    for (const img of state.stagedImages) {
      remainPreviews.push(img);
    }
    for (const img of remainPreviews) {
      if (ids.includes(img.id)) state.sentImagePreviews.set(img.id, img.previewUrl);
    }
    const keep = state.stagedImages.filter((i) => !ids.includes(i.id));
    state.stagedImages.length = 0;
    state.stagedImages.push(...keep);
    renderStaging();
  }

  /** 会话级重置时清空图片与 `@` / `/` 引用现场。 */
  function clearComposer() {
    clearStagedImages();
    state.sentImagePreviews.clear();
    clearStagedMentions();
    closeMentionMenu();
    closeSlashMenu();
  }

  // -------------------------------------------------------------------------
  // `/` 斜杠命令补全
  // -------------------------------------------------------------------------

  function closeSlashMenu() {
    state.slashTrigger = null;
    state.slashItems = [];
    state.slashActiveIdx = 0;
    if (slashMenu) {
      slashMenu.hidden = true;
      slashMenu.textContent = '';
    }
  }

  function isSlashMenuOpen() {
    return !!(slashMenu && !slashMenu.hidden && state.slashItems.length > 0);
  }

  function renderSlashResults(items) {
    if (!slashMenu || !state.slashTrigger) return;
    const list = Array.isArray(items) ? items : [];
    state.slashItems = list;
    state.slashActiveIdx = 0;
    slashMenu.textContent = '';
    if (list.length === 0) {
      slashMenu.hidden = true;
      return;
    }
    list.forEach((item, idx) => {
      const row = el('button', 'slash-item' + (idx === 0 ? ' active' : ''));
      row.type = 'button';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', idx === 0 ? 'true' : 'false');
      row.dataset.command = item.name;
      row.appendChild(el('span', 'slash-item-name', item.name));
      if (item.argHint) row.appendChild(el('span', 'slash-item-hint', item.argHint));
      row.appendChild(el('span', 'slash-item-desc', item.description));
      row.addEventListener('mousedown', (e) => {
        e.preventDefault();
        selectSlashItem(item, { execute: true });
      });
      slashMenu.appendChild(row);
    });
    slashMenu.hidden = false;
  }

  function updateSlashActive(delta) {
    if (!isSlashMenuOpen() || !slashMenu) return;
    const count = state.slashItems.length;
    state.slashActiveIdx = (state.slashActiveIdx + delta + count) % count;
    const rows = slashMenu.querySelectorAll('.slash-item');
    rows.forEach((r, i) => {
      const active = i === state.slashActiveIdx;
      r.classList.toggle('active', active);
      r.setAttribute('aria-selected', active ? 'true' : 'false');
      if (active && typeof r.scrollIntoView === 'function') {
        r.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  function selectSlashItem(item, opts) {
    if (!item) return;
    const shouldExecute =
      !!(opts && opts.execute) &&
      (!item.argHint || inputEl.value.trim().toLowerCase() === item.name);
    if (shouldExecute) {
      tryHandleSlashCommand(item.name);
      inputEl.focus();
      return;
    }
    const filled = item.name + (item.argHint ? ' ' : '');
    inputEl.value = filled;
    if (typeof inputEl.setSelectionRange === 'function') {
      inputEl.setSelectionRange(filled.length, filled.length);
    }
    autosizeInput();
    closeSlashMenu();
    inputEl.focus();
  }

  function handleSlashKeydown(e) {
    if (!slashMenu || slashMenu.hidden) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSlashMenu();
      return true;
    }
    if (!isSlashMenuOpen()) return false;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      updateSlashActive(1);
      return true;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      updateSlashActive(-1);
      return true;
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing) {
      e.preventDefault();
      selectSlashItem(state.slashItems[state.slashActiveIdx], { execute: e.key === 'Enter' });
      return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // `@` 上下文引用（文件 / 诊断报错 / Git 改动）
  // -------------------------------------------------------------------------

  const MENTION_KIND_LABEL = {
    problems: '诊断',
    git: 'Git',
    file: '文件',
  };

  function closeMentionMenu() {
    state.mentionTrigger = null;
    state.mentionItems = [];
    state.mentionActiveIdx = 0;
    if (state.mentionTimer) {
      clearTimeout(state.mentionTimer);
      state.mentionTimer = null;
    }
    if (mentionMenu) {
      mentionMenu.hidden = true;
      mentionMenu.textContent = '';
    }
  }

  function isMentionMenuOpen() {
    return !!(mentionMenu && !mentionMenu.hidden && state.mentionItems.length > 0);
  }

  function renderMentionStaging() {
    if (!mentionStaging) return;
    mentionStaging.textContent = '';
    mentionStaging.hidden = state.stagedMentions.length === 0;
    for (const item of state.stagedMentions) {
      const chip = el('span', 'mention-chip kind-' + item.kind);
      const prefix = item.kind === 'file' ? '' : '@';
      const label = el('span', 'mention-chip-label', prefix + item.label);
      label.title = item.detail || item.label;
      const del = el('button', 'mention-chip-remove', '×');
      del.type = 'button';
      del.title = `移除 ${item.label}`;
      del.setAttribute('aria-label', `移除引用 ${item.label}`);
      del.addEventListener('click', () => {
        const at = state.stagedMentions.findIndex((m) => m.id === item.id && m.kind === item.kind);
        if (at >= 0) state.stagedMentions.splice(at, 1);
        renderMentionStaging();
      });
      chip.append(label, del);
      mentionStaging.appendChild(chip);
    }
  }

  function clearStagedMentions() {
    state.inFlightMentions = false;
    if (state.stagedMentions.length) {
      state.stagedMentions.length = 0;
      renderMentionStaging();
    }
  }

  function commitStagedMentions() {
    if (!state.inFlightMentions) return;
    clearStagedMentions();
  }

  function selectMentionItem(item) {
    if (!item) return;
    if (state.mentionTrigger) {
      const next = stripMentionTrigger(inputEl.value, state.mentionTrigger);
      inputEl.value = next.text;
      if (typeof inputEl.setSelectionRange === 'function') {
        inputEl.setSelectionRange(next.caret, next.caret);
      }
      autosizeInput();
    }
    const exists = state.stagedMentions.some((m) => m.id === item.id && m.kind === item.kind);
    if (!exists) {
      if (state.stagedMentions.length >= MAX_MENTIONS_PER_MESSAGE) {
        showComposerNotice(`单条消息最多手动引用 ${MAX_MENTIONS_PER_MESSAGE} 项上下文`);
      } else {
        state.stagedMentions.push(item);
        renderMentionStaging();
      }
    }
    closeMentionMenu();
    inputEl.focus();
  }

  function renderMentionResults(params) {
    if (!mentionMenu || !state.mentionTrigger) return;
    closeSlashMenu();
    const items = Array.isArray(params && params.items) ? params.items : [];
    state.mentionItems = items;
    state.mentionActiveIdx = 0;
    mentionMenu.textContent = '';

    if (items.length === 0) {
      mentionMenu.appendChild(el('div', 'mention-empty', '未找到匹配的文件或上下文'));
      mentionMenu.hidden = false;
      return;
    }

    items.forEach((item, idx) => {
      const row = el('button', 'mention-item' + (idx === 0 ? ' active' : ''));
      row.type = 'button';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', idx === 0 ? 'true' : 'false');
      const badge = el(
        'span',
        'mention-badge kind-' + item.kind,
        MENTION_KIND_LABEL[item.kind] || '引用',
      );
      const main = el('span', 'mention-item-main');
      main.appendChild(
        el('span', 'mention-item-label', (item.kind === 'file' ? '' : '@') + item.label),
      );
      if (item.detail && item.detail !== item.label) {
        main.appendChild(el('span', 'mention-item-detail', item.detail));
      }
      row.append(badge, main);
      row.addEventListener('mousedown', (e) => {
        e.preventDefault();
        selectMentionItem(item);
      });
      mentionMenu.appendChild(row);
    });
    mentionMenu.hidden = false;
  }

  function updateMentionActive(delta) {
    if (!isMentionMenuOpen() || !mentionMenu) return;
    const count = state.mentionItems.length;
    state.mentionActiveIdx = (state.mentionActiveIdx + delta + count) % count;
    const rows = mentionMenu.querySelectorAll('.mention-item');
    rows.forEach((r, i) => {
      const active = i === state.mentionActiveIdx;
      r.classList.toggle('active', active);
      r.setAttribute('aria-selected', active ? 'true' : 'false');
      if (active && typeof r.scrollIntoView === 'function') {
        r.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  function handleComposerInput() {
    autosizeInput();
    const caret =
      typeof inputEl.selectionStart === 'number' ? inputEl.selectionStart : inputEl.value.length;
    const slashTrigger = extractSlashTrigger(inputEl.value, caret);
    if (slashTrigger) {
      closeMentionMenu();
      state.slashTrigger = slashTrigger;
      renderSlashResults(filterSlashCommands(slashTrigger.query));
      return;
    }
    closeSlashMenu();
    const trigger = extractMentionTrigger(inputEl.value, caret);
    if (!trigger) {
      closeMentionMenu();
      return;
    }
    state.mentionTrigger = trigger;
    if (state.mentionTimer) clearTimeout(state.mentionTimer);
    const delay = trigger.query ? 70 : 0;
    state.mentionTimer = setTimeout(() => {
      state.mentionTimer = null;
      vscode.postMessage({ kind: 'mention.query', query: trigger.query });
    }, delay);
  }

  function handleMentionKeydown(e) {
    if (!mentionMenu || mentionMenu.hidden) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMentionMenu();
      return true;
    }
    if (!isMentionMenuOpen()) return false;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      updateMentionActive(1);
      return true;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      updateMentionActive(-1);
      return true;
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing) {
      e.preventDefault();
      selectMentionItem(state.mentionItems[state.mentionActiveIdx]);
      return true;
    }
    return false;
  }

  /** 工具栏 `@` 按钮：在光标处插入 `@` 并立即弹出引用菜单。 */
  function triggerMentionFromButton() {
    closeSlashMenu();
    if (mentionMenu && !mentionMenu.hidden) {
      closeMentionMenu();
      inputEl.focus();
      return;
    }
    const val = inputEl.value;
    const caret = typeof inputEl.selectionStart === 'number' ? inputEl.selectionStart : val.length;
    const needSpace = caret > 0 && !/[\s@]$/.test(val.slice(0, caret));
    const insert = (needSpace ? ' ' : '') + '@';
    inputEl.value = val.slice(0, caret) + insert + val.slice(caret);
    const nextPos = caret + insert.length;
    if (typeof inputEl.setSelectionRange === 'function') {
      inputEl.setSelectionRange(nextPos, nextPos);
    }
    inputEl.focus();
    handleComposerInput();
  }

  // -------------------------------------------------------------------------
  // 发送 / 取消 / 计划开关
  // -------------------------------------------------------------------------

  function dispatchPrompt(promptText, modeFlags) {
    const images = collectStagedImages();
    const mentions = state.stagedMentions.slice();
    // 允许"只发图不写字"：粘一张报错截图然后直接回车是很常见的用法，
    // 要求必须凑一句文字只会让人把图存下来再翻回去贴。
    if ((!promptText && images.length === 0) || state.running) {
      state.inFlightImageIds = [];
      return;
    }
    state.inFlightMentions = mentions.length > 0;
    inputEl.value = '';
    autosizeInput();
    api.setRunning(true);
    // 不在本地回显：扩展侧会带上下文 chip 回发 user.message，避免出现两条重复消息
    vscode.postMessage({
      kind: 'send',
      prompt: promptText,
      ...modeFlags,
      ...(state.worktreeModeEnabled ? { worktree: true } : {}),
      images,
      ...(mentions.length ? { mentions } : {}),
    });
  }

  function tryHandleSlashCommand(rawText) {
    const parsed = parseSlashInput(rawText);
    if (!parsed) return false;
    const { command, args } = parsed;
    if (command === '/plan' || command === '/dev') {
      if (!args) {
        const mode = command === '/plan' ? 'plan' : 'dev';
        setComposerMode(mode);
        inputEl.value = '';
        autosizeInput();
        closeSlashMenu();
        showComposerNotice(
          mode === 'plan'
            ? '已切换到计划模式：先出方案、批准后执行'
            : '已切换到开发模式：只读与测试命令自动放行',
        );
        return true;
      }
      closeSlashMenu();
      dispatchPrompt(args, {
        planMode: command === '/plan',
        devMode: command === '/dev',
      });
      return true;
    }

    inputEl.value = '';
    autosizeInput();
    closeSlashMenu();
    switch (command) {
      case '/clear':
        vscode.postMessage({ kind: 'session.new' });
        return true;
      case '/rollback':
        vscode.postMessage({ kind: 'rollback.session', sessionId: state.currentSessionId });
        return true;
      case '/rules':
        vscode.postMessage({ kind: 'slash.rules' });
        return true;
      case '/compact':
        vscode.postMessage({ kind: 'slash.compact', sessionId: state.currentSessionId });
        return true;
      case '/export':
        vscode.postMessage({ kind: 'history.export', sessionId: state.currentSessionId });
        return true;
      default:
        return false;
    }
  }

  function send() {
    closeMentionMenu();
    closeSlashMenu();
    const text = inputEl.value.trim();
    if (state.running) {
      state.inFlightImageIds = [];
      return;
    }
    if (text && tryHandleSlashCommand(text)) return;
    dispatchPrompt(text, {
      planMode: state.planModeEnabled,
      ...(state.devModeEnabled ? { devMode: true } : {}),
    });
  }

  function syncIdleHint() {
    if (state.running || !composerHint) return;
    if (state.planModeEnabled) {
      composerHint.textContent = '计划模式：先出方案，批准后执行';
    } else if (state.devModeEnabled) {
      composerHint.textContent = '开发模式：只读与测试命令自动放行，写盘仍走 Diff';
    } else if (state.worktreeModeEnabled) {
      composerHint.textContent = '隔离模式：改动限定在独立 Git Worktree，审阅后再合并';
    } else {
      composerHint.textContent = 'Enter 发送 · @ 引用';
    }
  }

  const MODE_META = {
    cautious: {
      label: '审慎',
      title: '对话模式：审慎（命令与写盘均需审批 · 点击切换）',
    },
    dev: {
      label: '开发',
      title: '对话模式：开发（只读与测试自动放行，写盘仍走 Diff · 点击切换）',
    },
    plan: {
      label: '计划',
      title: '对话模式：计划（先只读调研给出方案，批准后再修改 · 点击切换）',
    },
  };

  function closeModePopover() {
    if (modePopover) modePopover.hidden = true;
    if (btnModeMenu) btnModeMenu.setAttribute('aria-expanded', 'false');
  }

  function toggleModePopover() {
    if (!modePopover) return;
    const willOpen = modePopover.hidden;
    api.closeMentionMenu();
    closeSlashMenu();
    if (api.closeModelPopover) api.closeModelPopover();
    modePopover.hidden = !willOpen;
    if (btnModeMenu) btnModeMenu.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
  }

  /** 对话模式切换：将审慎 / 开发 / 计划统一收进左下角选择器。 */
  function setComposerMode(mode) {
    const next = mode === 'plan' || mode === 'dev' ? mode : 'cautious';
    state.composerMode = next;
    state.planModeEnabled = next === 'plan';
    state.devModeEnabled = next === 'dev';
    const meta = MODE_META[next];
    if (modeLabelEl) modeLabelEl.textContent = meta.label;
    if (btnModeMenu) {
      btnModeMenu.dataset.mode = next;
      btnModeMenu.title = meta.title;
      btnModeMenu.classList.toggle('mode-plan', next === 'plan');
      btnModeMenu.classList.toggle('mode-dev', next === 'dev');
    }
    if (modePopover) {
      for (const opt of modePopover.querySelectorAll('.mode-popover-item[data-mode]')) {
        const elOpt = /** @type {HTMLElement} */ (opt);
        const active = elOpt.dataset.mode === next;
        elOpt.classList.toggle('active', active);
        elOpt.setAttribute('aria-checked', active ? 'true' : 'false');
        const check = elOpt.querySelector('.mode-popover-check');
        if (check) check.textContent = active ? '✓' : '';
      }
    }
    syncIdleHint();
  }

  /** 计划开关：保留原对外方法名，底层映射到统一下拉模式。 */
  function setPlanMode(on) {
    setComposerMode(on ? 'plan' : 'cautious');
  }

  /** 开发模式开关：保留原对外方法名，底层映射到统一下拉模式。 */
  function setDevMode(on) {
    setComposerMode(on ? 'dev' : 'cautious');
  }

  /** Git Worktree 隔离开关（Spec 002）：在独立工作树与临时分支执行改动。 */
  function setWorktreeMode(on) {
    state.worktreeModeEnabled = !!on;
    if (!btnWorktreeMode) return;
    btnWorktreeMode.classList.toggle('wt-on', state.worktreeModeEnabled);
    btnWorktreeMode.setAttribute('aria-pressed', state.worktreeModeEnabled ? 'true' : 'false');
    btnWorktreeMode.title = state.worktreeModeEnabled
      ? '隔离模式已开启：新会话将在独立 Git Worktree 中执行（点击关闭）'
      : '隔离模式：在独立 Git Worktree 工作树与临时分支执行改动，审阅后再合并回主工作区';
    syncIdleHint();
  }

  function cancel() {
    if (!state.running) return;
    composerHint.textContent = '正在停止…';
    vscode.postMessage({ kind: 'cancel' });
  }

  function autosizeInput() {
    // 空输入不参与测高：此时拿不到可信的 scrollHeight（实测截图里空输入被停在 180px
    // 上限，整块输入区占半个屏），而"空"本来就只需要一行的高度。清掉内联高度交回
    // CSS 的 min-height，等真有内容再按内容量。
    if (!inputEl.value) {
      inputEl.style.height = '';
      return;
    }
    inputEl.style.height = 'auto';
    const h = Math.min(inputEl.scrollHeight, 180);
    inputEl.style.height = h + 'px';
  }

  /** 从 DataTransfer / ClipboardData 里挑出图片文件。 */
  function imageFilesFrom(data) {
    if (!data) return [];
    const out = [];
    const files = data.files ? Array.from(data.files) : [];
    for (const f of files) if (String(f.type || '').startsWith('image/')) out.push(f);
    // 剪贴板截图在部分平台上只出现在 items 里，files 是空的
    if (out.length === 0 && data.items) {
      for (const it of Array.from(data.items)) {
        if (it.kind === 'file' && String(it.type || '').startsWith('image/')) {
          const f = it.getAsFile && it.getAsFile();
          if (f) out.push(f);
        }
      }
    }
    return out;
  }

  return {
    stageImageFiles,
    imageFilesFrom,
    commitStagedImages,
    commitStagedMentions,
    clearComposer,
    renderMentionResults,
    handleComposerInput,
    handleSlashKeydown,
    handleMentionKeydown,
    triggerMentionFromButton,
    closeMentionMenu,
    closeSlashMenu,
    tryHandleSlashCommand,
    send,
    cancel,
    setComposerMode,
    toggleModePopover,
    closeModePopover,
    setPlanMode,
    setDevMode,
    setWorktreeMode,
    autosizeInput,
  };
}
