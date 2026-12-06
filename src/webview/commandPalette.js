/**
 * 独立 Web 工作台全局命令面板（Ctrl+K / Cmd+K，Spec 007）。
 *
 * 职责：
 *  - 控制 `#wb-cmd-palette` 模态弹窗、`#wb-cmd-input` 搜索框与 `#wb-cmd-list` 命令列表；
 *  - 支持实时模糊子串过滤（匹配 `label` / `keywords` / `group`）；
 *  - 支持上下方向键选中、`Enter` 执行并关闭、`Esc` 或点击遮罩关闭；
 *  - 注册全局 `Ctrl+K` / `Cmd+K` 快捷键唤起（不干扰其它快捷键）；
 *  - 严禁使用 `innerHTML` 拼接不可信文本，一律使用 `createElement` + `textContent`。
 *
 * 零外部依赖，纯 ESM + JSDoc，满足 `tsconfig.web.json` 的 `checkJs` 检查。
 */

/**
 * @typedef {{
 *   id: string;
 *   label: string;
 *   group?: string;
 *   keywords?: string[] | string;
 *   shortcut?: string;
 *   run: () => void;
 * }} CommandPaletteItem
 *
 * @typedef {{
 *   getCommands?: () => CommandPaletteItem[];
 *   onClose?: () => void;
 * }} CommandPaletteOptions
 */

/**
 * 判断字符序列是否为目标字符串的模糊子序列。
 *
 * @param {string} needle
 * @param {string} haystack
 * @returns {boolean}
 */
function isSubsequence(needle, haystack) {
  if (!needle) return true;
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) ni += 1;
  }
  return ni === needle.length;
}

/**
 * 对命令列表执行实时模糊子串过滤并按相关度排序。
 * 优先级：label 精确前缀 > 全词子串匹配 > 模糊子序列匹配。
 *
 * @param {CommandPaletteItem[]} commands
 * @param {string} rawQuery
 * @returns {CommandPaletteItem[]}
 */
export function filterCommands(commands, rawQuery) {
  const list = Array.isArray(commands)
    ? commands.filter((c) => c && typeof c.label === 'string')
    : [];
  const query = String(rawQuery || '')
    .trim()
    .toLowerCase();
  if (!query) return list;

  const tokens = query.split(/\s+/).filter(Boolean);
  /** @type {Array<{ item: CommandPaletteItem; score: number; index: number }>} */
  const scored = [];

  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    const label = item.label.toLowerCase();
    const group = typeof item.group === 'string' ? item.group.toLowerCase() : '';
    const keywords = Array.isArray(item.keywords)
      ? item.keywords.join(' ').toLowerCase()
      : typeof item.keywords === 'string'
        ? item.keywords.toLowerCase()
        : '';
    const haystack = `${label} ${group} ${keywords}`;

    if (tokens.every((tok) => haystack.includes(tok))) {
      const score = label.startsWith(query) ? 0 : label.includes(query) ? 1 : 2;
      scored.push({ item, score, index: i });
    } else if (tokens.length === 1 && isSubsequence(tokens[0], haystack)) {
      scored.push({ item, score: 3, index: i });
    }
  }

  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.map((entry) => entry.item);
}

/**
 * 创建全局命令面板控制器。
 *
 * @param {CommandPaletteOptions} [options]
 */
export function createCommandPalette(options) {
  const opts = options || {};
  const getCommands =
    typeof opts.getCommands === 'function'
      ? opts.getCommands
      : () => /** @type {CommandPaletteItem[]} */ ([]);
  const onClose = typeof opts.onClose === 'function' ? opts.onClose : null;

  /** @type {CommandPaletteItem[]} */
  let filtered = [];
  let activeIndex = 0;

  const getModal = () => document.getElementById('wb-cmd-palette');
  const getInput = () =>
    /** @type {HTMLInputElement | null} */ (document.getElementById('wb-cmd-input'));
  const getList = () => document.getElementById('wb-cmd-list');

  function isOpen() {
    const modal = getModal();
    return Boolean(modal && !modal.hidden);
  }

  function updateActiveHighlight() {
    const listEl = getList();
    if (!listEl) return;
    const rows = listEl.querySelectorAll('.wb-cmd-item[data-cmd-index]');
    for (const node of rows) {
      const el = /** @type {HTMLElement} */ (node);
      const idx = Number(el.dataset.cmdIndex);
      const isActive = idx === activeIndex;
      el.classList.toggle('active', isActive);
      el.setAttribute('aria-selected', isActive ? 'true' : 'false');
      if (isActive && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function renderList() {
    const listEl = getList();
    if (!listEl) return;
    listEl.textContent = '';

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'wb-cmd-empty';
      empty.textContent = '无匹配命令';
      listEl.appendChild(empty);
      return;
    }

    if (activeIndex < 0) activeIndex = 0;
    if (activeIndex >= filtered.length) activeIndex = filtered.length - 1;

    for (let i = 0; i < filtered.length; i += 1) {
      const cmd = filtered[i];
      const item = document.createElement('button');
      item.type = 'button';
      item.className = i === activeIndex ? 'wb-cmd-item active' : 'wb-cmd-item';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', i === activeIndex ? 'true' : 'false');
      item.dataset.cmdId = cmd.id;
      item.dataset.cmdIndex = String(i);

      const left = document.createElement('span');
      left.className = 'wb-cmd-item-main';

      if (cmd.group) {
        const groupEl = document.createElement('span');
        groupEl.className = 'wb-cmd-group';
        groupEl.textContent = cmd.group;
        left.appendChild(groupEl);
      }

      const labelEl = document.createElement('span');
      labelEl.className = 'wb-cmd-label';
      labelEl.textContent = cmd.label;
      left.appendChild(labelEl);

      item.appendChild(left);

      if (cmd.shortcut) {
        const kbd = document.createElement('kbd');
        kbd.className = 'wb-cmd-kbd';
        kbd.textContent = cmd.shortcut;
        item.appendChild(kbd);
      }

      item.addEventListener('mouseenter', () => {
        activeIndex = i;
        updateActiveHighlight();
      });

      item.addEventListener('click', (e) => {
        e.preventDefault();
        executeAt(i);
      });

      listEl.appendChild(item);
    }
  }

  /** @param {string} query */
  function refresh(query) {
    filtered = filterCommands(getCommands(), query);
    activeIndex = 0;
    renderList();
  }

  /** @param {number} index */
  function executeAt(index) {
    const cmd = filtered[index];
    if (!cmd) return;
    close();
    if (typeof cmd.run === 'function') {
      cmd.run();
    }
  }

  function open() {
    const modal = getModal();
    if (!modal) return;
    modal.hidden = false;
    const input = getInput();
    if (input) {
      input.value = '';
    }
    refresh('');
    if (input && typeof input.focus === 'function') {
      input.focus();
    }
  }

  function close() {
    const modal = getModal();
    const wasOpen = Boolean(modal && !modal.hidden);
    if (modal) modal.hidden = true;
    const input = getInput();
    if (input) input.value = '';
    if (wasOpen && onClose) {
      onClose();
    }
  }

  function toggle() {
    if (isOpen()) close();
    else open();
  }

  /** @param {Event} e */
  function handleInput(e) {
    const target = /** @type {HTMLInputElement | null} */ (e.target);
    refresh(target ? target.value : '');
  }

  /** @param {KeyboardEvent} e */
  function handleInputKeydown(e) {
    if (!isOpen()) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filtered.length > 0) {
        activeIndex = (activeIndex + 1) % filtered.length;
        updateActiveHighlight();
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length > 0) {
        activeIndex = (activeIndex - 1 + filtered.length) % filtered.length;
        updateActiveHighlight();
      }
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (filtered.length > 0) {
        executeAt(activeIndex);
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  }

  /** @param {MouseEvent} e */
  function handleModalClick(e) {
    const modal = getModal();
    const target = /** @type {HTMLElement | null} */ (e.target);
    if (!modal || !target) return;
    if (target === modal || target.dataset.cmdBackdrop === 'true') {
      close();
    }
  }

  /** @param {KeyboardEvent} e */
  function handleGlobalKeydown(e) {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key || '').toLowerCase() === 'k') {
      e.preventDefault();
      toggle();
      return;
    }
    if (e.key === 'Escape' && isOpen()) {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  }

  const input = getInput();
  if (input) {
    input.addEventListener('input', handleInput);
    input.addEventListener('keydown', handleInputKeydown);
  }

  const modal = getModal();
  if (modal) {
    modal.addEventListener('click', handleModalClick);
  }

  document.addEventListener('keydown', handleGlobalKeydown);

  function dispose() {
    if (input) {
      input.removeEventListener('input', handleInput);
      input.removeEventListener('keydown', handleInputKeydown);
    }
    if (modal) {
      modal.removeEventListener('click', handleModalClick);
    }
    document.removeEventListener('keydown', handleGlobalKeydown);
  }

  return {
    open,
    close,
    toggle,
    isOpen,
    dispose,
  };
}
