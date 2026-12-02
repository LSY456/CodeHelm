// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultTransport,
  createVsCodeTransport,
  createWebSocketTransport,
} from './transport.js';
import { createEvents } from './events.js';

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  /** @type {MockWebSocket[]} */
  static instances = [];

  /** @param {string} url */
  constructor(url) {
    this.url = url;
    this.readyState = MockWebSocket.CONNECTING;
    this.sent = [];
    this.closed = false;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    MockWebSocket.instances.push(this);
  }

  /** @param {string} data */
  send(data) {
    this.sent.push(data);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = MockWebSocket.CLOSED;
    if (typeof this.onclose === 'function') {
      this.onclose({});
    }
  }

  triggerOpen() {
    this.readyState = MockWebSocket.OPEN;
    if (typeof this.onopen === 'function') {
      this.onopen({});
    }
  }

  /** @param {unknown} data */
  triggerMessage(data) {
    if (typeof this.onmessage === 'function') {
      this.onmessage({ data });
    }
  }

  triggerClose() {
    this.readyState = MockWebSocket.CLOSED;
    if (typeof this.onclose === 'function') {
      this.onclose({});
    }
  }
}

describe('createVsCodeTransport', () => {
  const origAcquire = globalThis.acquireVsCodeApi;

  afterEach(() => {
    if (origAcquire === undefined) {
      delete globalThis.acquireVsCodeApi;
    } else {
      globalThis.acquireVsCodeApi = origAcquire;
    }
  });

  it('透传 postMessage 并在 subscribe / unsubscribe 之间正确收发与解绑', () => {
    const posted = [];
    const transport = createVsCodeTransport({
      postMessage: (msg) => posted.push(msg),
    });

    expect(transport.kind).toBe('vscode');

    transport.postMessage({ kind: 'ready' });
    transport.postMessage({ kind: 'prompt', text: 'hi' });
    expect(posted).toEqual([{ kind: 'ready' }, { kind: 'prompt', text: 'hi' }]);

    const received = [];
    const unsubscribe = transport.subscribe((msg) => received.push(msg));

    window.dispatchEvent(new MessageEvent('message', { data: { kind: 'status', status: 'ok' } }));
    window.dispatchEvent(new MessageEvent('message', { data: null }));
    expect(received).toEqual([{ kind: 'status', status: 'ok' }, {}]);

    unsubscribe();
    window.dispatchEvent(
      new MessageEvent('message', { data: { kind: 'status', status: 'after' } }),
    );
    expect(received).toHaveLength(2);
  });

  it('未传 api 时默认调用全局 acquireVsCodeApi()', () => {
    const posted = [];
    const acquireSpy = vi.fn(() => ({ postMessage: (msg) => posted.push(msg) }));
    globalThis.acquireVsCodeApi = acquireSpy;

    const transport = createVsCodeTransport();
    transport.postMessage({ kind: 'ping' });

    expect(acquireSpy).toHaveBeenCalledTimes(1);
    expect(posted).toEqual([{ kind: 'ping' }]);
  });
});

describe('createWebSocketTransport', () => {
  /** @type {Array<{ dispose?: () => void }>} */
  const activeTransports = [];

  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    while (activeTransports.length > 0) {
      activeTransports.pop()?.dispose?.();
    }
    vi.useRealTimers();
  });

  function createTracked(opts) {
    const t = createWebSocketTransport({ WebSocketCtor: MockWebSocket, ...opts });
    activeTransports.push(t);
    return t;
  }

  it('未传 url 时根据 window.location 自动拼接 ws(s)://host/ws', () => {
    const t = createTracked();
    expect(t.kind).toBe('web');
    expect(MockWebSocket.instances).toHaveLength(1);
    const expectedProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const expectedHost = window.location.host || '127.0.0.1';
    expect(MockWebSocket.instances[0].url).toBe(`${expectedProto}//${expectedHost}/ws`);
  });

  it('建连成功后派发 connected 状态并自动发送 ready', () => {
    const t = createTracked({ url: 'ws://127.0.0.1:4321/ws' });
    const received = [];
    t.subscribe((msg) => received.push(msg));

    const ws = MockWebSocket.instances[0];
    expect(ws.url).toBe('ws://127.0.0.1:4321/ws');

    ws.triggerOpen();

    expect(received).toEqual([{ kind: 'status', status: 'connected', detail: '' }]);
    expect(ws.sent.map((raw) => JSON.parse(raw))).toEqual([{ kind: 'ready' }]);
  });

  it('OPEN 时直接 JSON 发送消息，收到合法 JSON 派发给全部订阅者并忽略非法 JSON', () => {
    const t = createTracked({ url: 'ws://localhost:3000/ws' });
    const subA = [];
    const subB = [];
    const unsubA = t.subscribe((msg) => subA.push(msg));
    t.subscribe((msg) => subB.push(msg));

    const ws = MockWebSocket.instances[0];
    ws.triggerOpen();
    ws.sent.length = 0;

    t.postMessage({ kind: 'prompt', text: 'hello' });
    expect(ws.sent).toEqual([JSON.stringify({ kind: 'prompt', text: 'hello' })]);

    ws.triggerMessage(
      JSON.stringify({ kind: 'event', method: 'message.delta', params: { delta: 'hi' } }),
    );
    ws.triggerMessage('{not-valid-json');
    ws.triggerMessage(12345);

    expect(subA).toEqual([
      { kind: 'status', status: 'connected', detail: '' },
      { kind: 'event', method: 'message.delta', params: { delta: 'hi' } },
    ]);
    expect(subB).toEqual(subA);

    unsubA();
    ws.triggerMessage(JSON.stringify({ kind: 'event', method: 'message.done', params: {} }));
    expect(subA).toHaveLength(2);
    expect(subB).toHaveLength(3);
  });

  it('未 OPEN 时最多缓存最近 20 条消息，建连后按序冲刷', () => {
    const t = createTracked({ url: 'ws://localhost:3000/ws' });
    const ws = MockWebSocket.instances[0];

    for (let i = 1; i <= 25; i += 1) {
      t.postMessage({ kind: 'queued', seq: i });
    }
    expect(ws.sent).toHaveLength(0);

    ws.triggerOpen();
    const sentMsgs = ws.sent.map((raw) => JSON.parse(raw));
    expect(sentMsgs[0]).toEqual({ kind: 'ready' });
    expect(sentMsgs.slice(1)).toHaveLength(20);
    expect(sentMsgs[1]).toEqual({ kind: 'queued', seq: 6 });
    expect(sentMsgs[20]).toEqual({ kind: 'queued', seq: 25 });
  });

  it('断线时派发 reconnecting 并按指数退避（500ms 起、8000ms 封顶）重连，重连成功后重置退避', () => {
    const t = createTracked({ url: 'ws://localhost:3000/ws' });
    const received = [];
    t.subscribe((msg) => received.push(msg));

    // 第 1 次断线 -> 500ms 后重连
    MockWebSocket.instances[0].triggerClose();
    expect(received[received.length - 1]).toEqual({
      kind: 'status',
      status: 'reconnecting',
      detail: '连接已断开，正在重连…',
    });

    vi.advanceTimersByTime(499);
    expect(MockWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(MockWebSocket.instances).toHaveLength(2);

    // 后续连续断线验证退避序列：1000 -> 2000 -> 4000 -> 8000 -> 8000（封顶）
    const expectedDelays = [1000, 2000, 4000, 8000, 8000];
    for (const delay of expectedDelays) {
      const countBefore = MockWebSocket.instances.length;
      MockWebSocket.instances[countBefore - 1].triggerClose();
      vi.advanceTimersByTime(delay - 1);
      expect(MockWebSocket.instances).toHaveLength(countBefore);
      vi.advanceTimersByTime(1);
      expect(MockWebSocket.instances).toHaveLength(countBefore + 1);
    }

    // 建连成功后重置退避，再次断线应回到 500ms
    const recoveredWs = MockWebSocket.instances[MockWebSocket.instances.length - 1];
    recoveredWs.triggerOpen();
    expect(recoveredWs.sent.map((raw) => JSON.parse(raw))).toEqual([{ kind: 'ready' }]);

    const countBeforeReset = MockWebSocket.instances.length;
    recoveredWs.triggerClose();
    vi.advanceTimersByTime(500);
    expect(MockWebSocket.instances).toHaveLength(countBeforeReset + 1);
  });

  it('dispose() 立即关闭 WS、不派发 reconnecting 且取消所有重连定时器', () => {
    const t = createTracked({ url: 'ws://localhost:3000/ws' });
    const received = [];
    t.subscribe((msg) => received.push(msg));

    const ws1 = MockWebSocket.instances[0];
    ws1.triggerOpen();
    received.length = 0;

    // 主动 dispose 关闭活跃连接
    t.dispose();
    expect(ws1.closed).toBe(true);
    expect(received).toEqual([]);

    // 推进足够久的时间，不会触发重连
    vi.advanceTimersByTime(60000);
    expect(MockWebSocket.instances).toHaveLength(1);

    // dispose 后发送消息应被忽略
    t.postMessage({ kind: 'after.dispose' });
    expect(ws1.sent.some((raw) => raw.includes('after.dispose'))).toBe(false);
  });

  it('在重连等待期间调用 dispose() 应取消挂起的重连定时器', () => {
    const t = createTracked({ url: 'ws://localhost:3000/ws' });
    MockWebSocket.instances[0].triggerClose();

    vi.advanceTimersByTime(250);
    t.dispose();

    vi.advanceTimersByTime(60000);
    expect(MockWebSocket.instances).toHaveLength(1);
  });
});

describe('createDefaultTransport', () => {
  const origAcquire = globalThis.acquireVsCodeApi;
  const origWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    MockWebSocket.instances = [];
  });

  afterEach(() => {
    if (origAcquire === undefined) {
      delete globalThis.acquireVsCodeApi;
    } else {
      globalThis.acquireVsCodeApi = origAcquire;
    }
    if (origWebSocket === undefined) {
      delete globalThis.WebSocket;
    } else {
      globalThis.WebSocket = origWebSocket;
    }
  });

  it('存在 acquireVsCodeApi 时返回 vscode transport', () => {
    globalThis.acquireVsCodeApi = () => ({ postMessage: vi.fn() });
    const transport = createDefaultTransport();
    expect(transport.kind).toBe('vscode');
  });

  it('不存在 acquireVsCodeApi 时返回 web transport', () => {
    delete globalThis.acquireVsCodeApi;
    globalThis.WebSocket = MockWebSocket;
    const transport = createDefaultTransport();
    try {
      expect(transport.kind).toBe('web');
      expect(MockWebSocket.instances).toHaveLength(1);
    } finally {
      transport.dispose?.();
    }
  });
});

describe('createEvents transport 适配与浏览器端事件分发', () => {
  it('installEventBridge 优先走 ctx.transport.subscribe 并分发 web.diff.open 与 history.exported', () => {
    const handlers = new Set();
    const transport = {
      kind: 'web',
      postMessage: vi.fn(),
      subscribe: vi.fn((fn) => {
        handlers.add(fn);
        return () => handlers.delete(fn);
      }),
    };
    const api = {
      setStatus: vi.fn(),
      openWebDiff: vi.fn(),
      downloadExportedMarkdown: vi.fn(),
    };
    const events = createEvents({
      transport,
      state: { pinned: true },
      dom: { btnJump: { hidden: true } },
      api,
      reportDiag: vi.fn(),
    });

    const unsub = events.installEventBridge();
    expect(transport.subscribe).toHaveBeenCalledTimes(1);

    for (const fn of handlers) {
      fn({ kind: 'status', status: 'connected', detail: '' });
      fn({ kind: 'event', method: 'web.diff.open', params: { patchId: 'p1' } });
      fn({
        kind: 'event',
        method: 'history.exported',
        params: { filename: 'chat.md', content: '# hi' },
      });
    }

    expect(api.setStatus).toHaveBeenCalledWith('connected', '');
    expect(api.openWebDiff).toHaveBeenCalledWith({ patchId: 'p1' });
    expect(api.downloadExportedMarkdown).toHaveBeenCalledWith({
      filename: 'chat.md',
      content: '# hi',
    });

    unsub();
    expect(handlers.size).toBe(0);
  });

  it('未注入 ctx.transport 时回落到 window message 事件监听', () => {
    const api = {
      setStatus: vi.fn(),
    };
    const events = createEvents({
      state: { pinned: true },
      dom: { btnJump: { hidden: true } },
      api,
      reportDiag: vi.fn(),
    });

    const unsub = events.installEventBridge();
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { kind: 'status', status: 'reconnecting', detail: 'retry' },
      }),
    );
    expect(api.setStatus).toHaveBeenCalledWith('reconnecting', 'retry');
    unsub();
  });
});
