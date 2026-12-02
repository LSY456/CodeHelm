/**
 * 浏览器端轻量行级 Diff 审阅器 + Markdown Blob 导出（Spec 004）。
 *
 * 设计目标：
 *  - 零外部依赖、体积极简，适配 320 KB VSIX 预算；
 *  - 常规文件（两文本总行数 <= 1200）走标准 LCS 行级 Diff；
 *  - 超大文本自动降级为「首尾公共前后缀剥离 + 中段删/增块对比」，避免 O(N²) 卡顿；
 *  - 审阅浮层（#web-diff-modal）提供应用 / 拒绝 / 关闭操作，回传既有 patch.accept / patch.reject 协议。
 */

/** @typedef {'ctx' | 'add' | 'del'} DiffRowKind */

/**
 * @typedef {Object} DiffRow
 * @property {DiffRowKind} kind
 * @property {number | null} oldLine
 * @property {number | null} newLine
 * @property {string} text
 */

/**
 * @typedef {Object} LineDiffResult
 * @property {DiffRow[]} rows
 * @property {number} additions
 * @property {number} deletions
 */

/** 超过此总行数时跳过 LCS 动态规划，改用前后缀剥离 + 顺序删/增块对比 */
const MAX_LCS_TOTAL_LINES = 1200;

/**
 * 将文本按行切分（统一 CRLF 为 LF；空串或空值视作 0 行）。
 * @param {string | undefined | null} text
 * @returns {string[]}
 */
function splitLines(text) {
  if (text === undefined || text === null || text === '') return [];
  return String(text).replace(/\r\n/g, '\n').split('\n');
}

/**
 * 计算两段文本的行级 Diff。
 * @param {string | undefined | null} oldText
 * @param {string | undefined | null} newText
 * @returns {LineDiffResult}
 */
export function computeLineDiff(oldText, newText) {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const oldLen = oldLines.length;
  const newLen = newLines.length;

  // 1. 剥离公共前缀
  let prefix = 0;
  const minLen = Math.min(oldLen, newLen);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  // 2. 剥离公共后缀（不与前缀重叠）
  let suffix = 0;
  while (
    suffix < oldLen - prefix &&
    suffix < newLen - prefix &&
    oldLines[oldLen - 1 - suffix] === newLines[newLen - 1 - suffix]
  ) {
    suffix += 1;
  }

  /** @type {DiffRow[]} */
  const rows = [];
  let additions = 0;
  let deletions = 0;

  for (let i = 0; i < prefix; i += 1) {
    rows.push({ kind: 'ctx', oldLine: i + 1, newLine: i + 1, text: oldLines[i] });
  }

  const midOldLen = oldLen - prefix - suffix;
  const midNewLen = newLen - prefix - suffix;

  if (midOldLen > 0 || midNewLen > 0) {
    if (oldLen + newLen > MAX_LCS_TOTAL_LINES) {
      // 超大文本降级：直接输出中段删除块 + 新增块，时间/空间均为 O(N)
      for (let i = 0; i < midOldLen; i += 1) {
        rows.push({
          kind: 'del',
          oldLine: prefix + i + 1,
          newLine: null,
          text: oldLines[prefix + i],
        });
        deletions += 1;
      }
      for (let j = 0; j < midNewLen; j += 1) {
        rows.push({
          kind: 'add',
          oldLine: null,
          newLine: prefix + j + 1,
          text: newLines[prefix + j],
        });
        additions += 1;
      }
    } else {
      // 标准自底向上 LCS 动态规划
      const width = midNewLen + 1;
      const dp = new Int32Array((midOldLen + 1) * width);
      for (let i = midOldLen - 1; i >= 0; i -= 1) {
        const a = oldLines[prefix + i];
        const rowOff = i * width;
        const nextRowOff = (i + 1) * width;
        for (let j = midNewLen - 1; j >= 0; j -= 1) {
          if (a === newLines[prefix + j]) {
            dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
          } else {
            const down = dp[nextRowOff + j];
            const right = dp[rowOff + j + 1];
            dp[rowOff + j] = down >= right ? down : right;
          }
        }
      }

      // 前向回溯，变更处先展示删除再展示新增
      let i = 0;
      let j = 0;
      while (i < midOldLen && j < midNewLen) {
        if (oldLines[prefix + i] === newLines[prefix + j]) {
          rows.push({
            kind: 'ctx',
            oldLine: prefix + i + 1,
            newLine: prefix + j + 1,
            text: oldLines[prefix + i],
          });
          i += 1;
          j += 1;
        } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
          rows.push({
            kind: 'del',
            oldLine: prefix + i + 1,
            newLine: null,
            text: oldLines[prefix + i],
          });
          deletions += 1;
          i += 1;
        } else {
          rows.push({
            kind: 'add',
            oldLine: null,
            newLine: prefix + j + 1,
            text: newLines[prefix + j],
          });
          additions += 1;
          j += 1;
        }
      }
      while (i < midOldLen) {
        rows.push({
          kind: 'del',
          oldLine: prefix + i + 1,
          newLine: null,
          text: oldLines[prefix + i],
        });
        deletions += 1;
        i += 1;
      }
      while (j < midNewLen) {
        rows.push({
          kind: 'add',
          oldLine: null,
          newLine: prefix + j + 1,
          text: newLines[prefix + j],
        });
        additions += 1;
        j += 1;
      }
    }
  }

  for (let k = 0; k < suffix; k += 1) {
    const oldIdx = oldLen - suffix + k;
    const newIdx = newLen - suffix + k;
    rows.push({
      kind: 'ctx',
      oldLine: oldIdx + 1,
      newLine: newIdx + 1,
      text: oldLines[oldIdx],
    });
  }

  return { rows, additions, deletions };
}

/**
 * 组装浏览器端 Diff 审阅浮层与 Markdown Blob 导出能力。
 * @param {{ vscode?: { postMessage: (msg: any) => void }, transport?: { postMessage: (msg: any) => void } }} [ctx]
 */
export function createWebDiff(ctx) {
  let activePatchId = '';

  const getModal = () => document.getElementById('web-diff-modal');
  const getTitle = () => document.getElementById('web-diff-title');
  const getStats = () => document.getElementById('web-diff-stats');
  const getDesc = () => document.getElementById('web-diff-desc');
  const getBody = () => document.getElementById('web-diff-body');
  const getBtnAccept = () =>
    /** @type {HTMLButtonElement | null} */ (document.getElementById('btn-web-diff-accept'));
  const getBtnReject = () =>
    /** @type {HTMLButtonElement | null} */ (document.getElementById('btn-web-diff-reject'));
  const getBtnClose = () => document.getElementById('btn-web-diff-close');
  const getBackdrop = () => document.getElementById('web-diff-backdrop');

  /** @param {Record<string, any>} msg */
  function post(msg) {
    const sender = ctx && (ctx.vscode || ctx.transport);
    if (sender && typeof sender.postMessage === 'function') {
      sender.postMessage(msg);
    }
  }

  function closeWebDiff() {
    activePatchId = '';
    const modal = getModal();
    if (modal) modal.hidden = true;
    const titleEl = getTitle();
    if (titleEl) {
      titleEl.textContent = '';
      titleEl.removeAttribute('title');
    }
    const statsEl = getStats();
    if (statsEl) statsEl.textContent = '';
    const descEl = getDesc();
    if (descEl) {
      descEl.textContent = '';
      descEl.hidden = true;
    }
    const bodyEl = getBody();
    if (bodyEl) bodyEl.textContent = '';
  }

  function isWebDiffOpen() {
    const modal = getModal();
    return Boolean(modal && !modal.hidden);
  }

  /**
   * 渲染并打开轻量行级 Diff 审阅浮层。
   * @param {{ patchId?: string, path?: string, oldContent?: string, newContent?: string, description?: string }} patch
   */
  function openWebDiff(patch) {
    if (!patch) return;
    const modal = getModal();
    if (!modal) return;

    activePatchId = typeof patch.patchId === 'string' ? patch.patchId : '';
    const fileLabel = typeof patch.path === 'string' && patch.path ? patch.path : '未命名文件';

    const titleEl = getTitle();
    if (titleEl) {
      titleEl.textContent = fileLabel;
      titleEl.title = fileLabel;
    }

    const descEl = getDesc();
    if (descEl) {
      const desc = typeof patch.description === 'string' ? patch.description.trim() : '';
      descEl.textContent = desc;
      descEl.hidden = !desc;
    }

    const diff = computeLineDiff(patch.oldContent, patch.newContent);

    const statsEl = getStats();
    if (statsEl) {
      statsEl.textContent = '';
      const addSpan = document.createElement('span');
      addSpan.className = 'diff-add';
      addSpan.textContent = `+${diff.additions}`;
      const sep = document.createTextNode(' / ');
      const delSpan = document.createElement('span');
      delSpan.className = 'diff-del';
      delSpan.textContent = `-${diff.deletions}`;
      statsEl.append(addSpan, sep, delSpan);
    }

    const bodyEl = getBody();
    if (bodyEl) {
      bodyEl.textContent = '';
      if (diff.rows.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'web-diff-empty muted';
        empty.textContent = '（文件内容无变化）';
        bodyEl.appendChild(empty);
      } else {
        const frag = document.createDocumentFragment();
        for (const row of diff.rows) {
          const lineEl = document.createElement('div');
          lineEl.className = `web-diff-row web-diff-row-${row.kind}`;

          const oldLn = document.createElement('span');
          oldLn.className = 'web-diff-ln web-diff-ln-old';
          oldLn.textContent = row.oldLine === null ? '' : String(row.oldLine);

          const newLn = document.createElement('span');
          newLn.className = 'web-diff-ln web-diff-ln-new';
          newLn.textContent = row.newLine === null ? '' : String(row.newLine);

          const sign = document.createElement('span');
          sign.className = 'web-diff-sign';
          sign.textContent = row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' ';

          const code = document.createElement('span');
          code.className = 'web-diff-code';
          code.textContent = row.text;

          lineEl.append(oldLn, newLn, sign, code);
          frag.appendChild(lineEl);
        }
        bodyEl.appendChild(frag);
      }
      bodyEl.scrollTop = 0;
    }

    const btnAccept = getBtnAccept();
    const btnReject = getBtnReject();
    if (btnAccept) btnAccept.disabled = !activePatchId;
    if (btnReject) btnReject.disabled = !activePatchId;

    modal.hidden = false;
  }

  /**
   * 触发浏览器端 Markdown 文件下载（无 URL.createObjectURL 时安全降级不抛错）。
   * @param {{ filename?: string, content?: string } | null | undefined} payload
   * @returns {boolean}
   */
  function downloadExportedMarkdown(payload) {
    if (!payload || typeof payload.content !== 'string') return false;
    if (
      typeof Blob !== 'function' ||
      typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function'
    ) {
      return false;
    }
    const filename =
      typeof payload.filename === 'string' && payload.filename.trim()
        ? payload.filename.trim()
        : 'codehelm-session.md';
    const blob = new Blob([payload.content], { type: 'text/markdown;charset=utf-8' });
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

  // 绑定浮层交互按钮（单次初始化）
  const btnAccept = getBtnAccept();
  if (btnAccept) {
    btnAccept.addEventListener('click', () => {
      if (!activePatchId) return;
      const patchId = activePatchId;
      post({ kind: 'patch.accept', patchId });
      closeWebDiff();
    });
  }
  const btnReject = getBtnReject();
  if (btnReject) {
    btnReject.addEventListener('click', () => {
      if (!activePatchId) return;
      const patchId = activePatchId;
      post({ kind: 'patch.reject', patchId });
      closeWebDiff();
    });
  }
  const btnClose = getBtnClose();
  if (btnClose) {
    btnClose.addEventListener('click', closeWebDiff);
  }
  const backdrop = getBackdrop();
  if (backdrop) {
    backdrop.addEventListener('click', closeWebDiff);
  }

  return {
    openWebDiff,
    closeWebDiff,
    isWebDiffOpen,
    downloadExportedMarkdown,
  };
}
