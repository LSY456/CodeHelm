/**
 * 前端 Transport 通信抽象层（Spec 004）。
 *
 * 屏蔽宿主环境差异：
 *   - VS Code Webview：走 `acquireVsCodeApi().postMessage` 与 `window.addEventListener('message', ...)`；
 *   - 独立 Web 浏览器：走 WebSocket（自动 `ready` 握手、未建连消息缓冲冲刷、断线指数退避重连）。
 *
 * 零外部依赖，纯 ESM + JSDoc，满足 `tsconfig.web.json` 的 `checkJs` 检查。
 */
/* global acquireVsCodeApi */

/**
 * @typedef {'vscode' | 'web'} TransportKind
 *
 * @typedef {(msg: Record<string, any>) => void} TransportHandler
 *
 * @typedef {() => void} Unsubscribe
 *
 * @typedef {{
 *   kind: TransportKind;
 *   postMessage(msg: unknown): void;
 *   subscribe(handler: TransportHandler): Unsubscribe;
 *   dispose?: () => void;
 * }} PanelTransport
 *
 * @typedef {{
 *   postMessage(message: unknown): void;
 *   getState?: () => unknown;
 *   setState?: (state: unknown) => void;
 * }} VsCodeApiLike
 *
 * @typedef {{
 *   readyState: number;
 *   onopen: ((ev: any) => any) | null;
 *   onmessage: ((ev: any) => any) | null;
 *   onclose: ((ev: any) => any) | null;
 *   onerror: ((ev: any) => any) | null;
 *   send(data: string): void;
 *   close(code?: number, reason?: string): void;
 * }} WebSocketLike
 *
 * @typedef {(new (url: string) => WebSocketLike) & { OPEN?: number }} WebSocketCtorLike
 *
 * @typedef {{
 *   url?: string;
 *   WebSocketCtor?: WebSocketCtorLike;
 *   retryBaseMs?: number;
 *   retryMaxMs?: number;
 * }} WebSocketTransportOptions
 */

const MAX_PENDING_QUEUE = 20;
const DEFAULT_RETRY_BASE_MS = 500;
const DEFAULT_RETRY_MAX_MS = 8000;
const WS_OPEN_STATE = 1;

/**
 * 根据当前页面地址拼接默认 WebSocket 端点：`ws(s)://${location.host}/ws`。
 *
 * @returns {string}
 */
function resolveDefaultWsUrl() {
  const loc = typeof window !== 'undefined' && window.location ? window.location : null;
  const protocol = loc && loc.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = loc && loc.host ? loc.host : '127.0.0.1';
  return `${protocol}//${host}/ws`;
}

/**
 * 创建 VS Code Webview 通信适配器。
 *
 * @param {VsCodeApiLike} [api] 可选注入（测试用）；省略时调用 `acquireVsCodeApi()`
 * @returns {PanelTransport}
 */
export function createVsCodeTransport(api) {
  const vscodeApi = api || acquireVsCodeApi();

  return {
    kind: 'vscode',
    postMessage(msg) {
      vscodeApi.postMessage(msg);
    },
    subscribe(handler) {
      /** @param {MessageEvent} e */
      const listener = (e) => {
        handler(e && e.data ? e.data : {});
      };
      window.addEventListener('message', listener);
      return () => {
        window.removeEventListener('message', listener);
      };
    },
  };
}

/**
 * 创建浏览器端 WebSocket 通信适配器。
 *
 * @param {WebSocketTransportOptions} [opts]
 * @returns {PanelTransport}
 */
export function createWebSocketTransport(opts = {}) {
  const url = opts.url || resolveDefaultWsUrl();
  const WsCtor =
    opts.WebSocketCtor ||
    /** @type {WebSocketCtorLike | undefined} */ (
      typeof globalThis.WebSocket === 'function' ? globalThis.WebSocket : undefined
    );
  const retryBaseMs =
    typeof opts.retryBaseMs === 'number' && opts.retryBaseMs > 0
      ? opts.retryBaseMs
      : DEFAULT_RETRY_BASE_MS;
  const retryMaxMs =
    typeof opts.retryMaxMs === 'number' && opts.retryMaxMs >= retryBaseMs
      ? opts.retryMaxMs
      : Math.max(retryBaseMs, DEFAULT_RETRY_MAX_MS);
  const openState = WsCtor && typeof WsCtor.OPEN === 'number' ? WsCtor.OPEN : WS_OPEN_STATE;

  /** @type {Set<TransportHandler>} */
  const subscribers = new Set();
  /** @type {unknown[]} */
  const pendingQueue = [];
  /** @type {WebSocketLike | null} */
  let socket = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let retryTimer = null;
  let retryAttempt = 0;
  let disposed = false;

  /** @param {Record<string, any>} msg */
  function emit(msg) {
    for (const handler of [...subscribers]) {
      handler(msg);
    }
  }

  /** @param {WebSocketLike | null} ws */
  function isOpen(ws) {
    return Boolean(ws && ws.readyState === openState);
  }

  function scheduleReconnect() {
    if (disposed || retryTimer !== null) return;
    const delay = Math.min(retryMaxMs, retryBaseMs * Math.pow(2, retryAttempt));
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!disposed) {
        connect();
      }
    }, delay);
  }

  function flushQueue() {
    while (pendingQueue.length > 0 && isOpen(socket)) {
      const msg = pendingQueue.shift();
      socket.send(JSON.stringify(msg));
    }
  }

  function connect() {
    if (disposed || !WsCtor) return;
    /** @type {WebSocketLike} */
    let ws;
    try {
      ws = new WsCtor(url);
    } catch {
      emit({ kind: 'status', status: 'reconnecting', detail: '连接已断开，正在重连…' });
      scheduleReconnect();
      return;
    }
    socket = ws;

    ws.onopen = () => {
      if (disposed || ws !== socket) return;
      retryAttempt = 0;
      emit({ kind: 'status', status: 'connected', detail: '' });
      if (isOpen(ws)) {
        ws.send(JSON.stringify({ kind: 'ready' }));
      }
      flushQueue();
    };

    ws.onmessage = (event) => {
      if (disposed || ws !== socket) return;
      if (!event || typeof event.data !== 'string') return;
      /** @type {unknown} */
      let parsed;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        return;
      }
      if (parsed && typeof parsed === 'object') {
        emit(/** @type {Record<string, any>} */ (parsed));
      }
    };

    ws.onerror = () => {
      // 错误后通常伴随 close 事件触发重连；此处静默避免未捕获异常
    };

    ws.onclose = () => {
      if (disposed || ws !== socket) return;
      socket = null;
      emit({ kind: 'status', status: 'reconnecting', detail: '连接已断开，正在重连…' });
      scheduleReconnect();
    };
  }

  connect();

  return {
    kind: 'web',
    postMessage(msg) {
      if (disposed) return;
      if (isOpen(socket)) {
        socket.send(JSON.stringify(msg));
        return;
      }
      if (pendingQueue.length >= MAX_PENDING_QUEUE) {
        pendingQueue.shift();
      }
      pendingQueue.push(msg);
    },
    subscribe(handler) {
      subscribers.add(handler);
      return () => {
        subscribers.delete(handler);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (socket) {
        const current = socket;
        socket = null;
        try {
          current.close();
        } catch {
          // 主动销毁时忽略关闭异常
        }
      }
      pendingQueue.length = 0;
      subscribers.clear();
    },
  };
}

/**
 * 按当前运行环境创建默认 Transport：
 * VS Code Webview 存在 `acquireVsCodeApi` 时走 VS Code 适配器，否则走 WebSocket 适配器。
 *
 * @returns {PanelTransport}
 */
export function createDefaultTransport() {
  if (typeof acquireVsCodeApi === 'function') {
    return createVsCodeTransport();
  }
  return createWebSocketTransport();
}
