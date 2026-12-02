import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { startDaemonServer, type DaemonServerHandle } from './server';
import { attachWebBridge } from './webBridge';

interface BridgeMsg {
  kind: string;
  method?: string;
  params?: Record<string, unknown>;
  state?: Record<string, unknown>;
  sessionId?: string;
  status?: string;
  detail?: string;
}

class TestBrowserClient {
  readonly messages: BridgeMsg[] = [];
  private readonly waiters: Array<{
    pred: (m: BridgeMsg) => boolean;
    resolve: (m: BridgeMsg) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as BridgeMsg;
      this.messages.push(msg);
      for (let i = this.waiters.length - 1; i >= 0; i--) {
        const w = this.waiters[i];
        if (w.pred(msg)) {
          clearTimeout(w.timer);
          this.waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
    });
  }

  send(payload: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(payload));
  }

  waitFor(pred: (m: BridgeMsg) => boolean, timeoutMs = 8000): Promise<BridgeMsg> {
    const existing = this.messages.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`等待消息超时，已收到 ${this.messages.length} 条消息`));
      }, timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.ws.readyState === WebSocket.CLOSED) return resolve();
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

describe('webBridge 端到端集成测试', () => {
  const token = 'test-bridge-token';
  let tmpDir: string;
  let daemon: DaemonServerHandle;
  let wss: WebSocketServer;
  let wssPort: number;
  let bridgeHandles: Array<{ close(): void }> = [];

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-webbridge-'));
    fs.writeFileSync(
      path.join(tmpDir, 'AGENTS.md'),
      '# 项目规范\n- 使用 TypeScript 严格模式\n',
      'utf8',
    );
    fs.writeFileSync(path.join(tmpDir, 'hello.ts'), 'export const greeting = "hi";\n', 'utf8');

    daemon = await startDaemonServer({ token, workspaceRoot: tmpDir, agent: 'mock' });
    bridgeHandles = [];
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => wss.once('listening', resolve));
    wssPort = (wss.address() as { port: number }).port;
    wss.on('connection', (clientWs) => {
      bridgeHandles.push(
        attachWebBridge(clientWs, {
          daemonPort: daemon.port,
          daemonToken: token,
          workspaceRoot: tmpDir,
          locale: 'zh-cn',
        }),
      );
    });
  });

  afterEach(async () => {
    for (const h of bridgeHandles) h.close();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function connectClient(): Promise<TestBrowserClient> {
    const ws = new WebSocket(`ws://127.0.0.1:${wssPort}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return new TestBrowserClient(ws);
  }

  it('ready 握手返回 init 快照（含 sessionId、connected: true、agent: mock）', async () => {
    const client = await connectClient();
    try {
      client.send({ kind: 'ready' });
      const init = await client.waitFor((m) => m.kind === 'init');
      expect(init.state?.connected).toBe(true);
      expect(init.state?.agent).toBe('mock');
      expect(typeof init.state?.sessionId).toBe('string');
      expect((init.state?.sessionId as string).length).toBeGreaterThan(0);
      expect(init.state?.locale).toBe('zh-cn');
      expect(init.state?.worktreeDefault).toBe(false);
    } finally {
      await client.close();
    }
  });

  it('send 普通对话收到 user.message、message.delta、session.ended', async () => {
    const client = await connectClient();
    try {
      client.send({ kind: 'ready' });
      await client.waitFor((m) => m.kind === 'init');

      client.send({ kind: 'send', prompt: '你好，介绍一下这个项目' });

      const userMsg = await client.waitFor(
        (m) => m.kind === 'event' && m.method === 'user.message',
      );
      expect(userMsg.params?.text).toBe('你好，介绍一下这个项目');

      const delta = await client.waitFor((m) => m.kind === 'event' && m.method === 'message.delta');
      expect(typeof delta.params?.delta).toBe('string');

      const ended = await client.waitFor((m) => m.kind === 'event' && m.method === 'session.ended');
      expect(ended.params?.reason).toBe('completed');
    } finally {
      await client.close();
    }
  });

  it('send 修改文件（write edit）→ file.patch.pending → patch.openDiff → web.diff.open → patch.accept 落盘', async () => {
    const client = await connectClient();
    try {
      client.send({ kind: 'ready' });
      await client.waitFor((m) => m.kind === 'init');

      client.send({ kind: 'send', prompt: 'write edit demo file' });

      const pending = await client.waitFor(
        (m) => m.kind === 'event' && m.method === 'file.patch.pending',
      );
      const patchId = pending.params?.patchId as string;
      const targetPath = pending.params?.path as string;
      const newContent = pending.params?.newContent as string;
      expect(patchId).toBeTruthy();
      expect(targetPath).toBeTruthy();

      client.send({ kind: 'patch.openDiff', patchId });
      const diffOpen = await client.waitFor(
        (m) => m.kind === 'event' && m.method === 'web.diff.open',
      );
      expect(diffOpen.params?.patchId).toBe(patchId);
      expect(diffOpen.params?.newContent).toBe(newContent);

      client.send({ kind: 'patch.accept', patchId });
      const result = await client.waitFor(
        (m) => m.kind === 'event' && m.method === 'file.patch.result',
      );
      expect(result.params?.patchId).toBe(patchId);
      expect(result.params?.accepted).toBe(true);
      expect(result.params?.applied).toBe(true);

      await client.waitFor((m) => m.kind === 'event' && m.method === 'session.ended');
      expect(fs.existsSync(targetPath)).toBe(true);
      expect(fs.readFileSync(targetPath, 'utf8')).toBe(newContent);
    } finally {
      await client.close();
    }
  });

  it('slash.rules 返回项目规范，history.export 返回 Markdown 正文', async () => {
    const client = await connectClient();
    try {
      client.send({ kind: 'ready' });
      const init = await client.waitFor((m) => m.kind === 'init');
      const sid = init.state?.sessionId as string;

      client.send({ kind: 'slash.rules' });
      const rulesNotice = await client.waitFor(
        (m) =>
          m.kind === 'event' &&
          m.method === 'notice' &&
          String(m.params?.text ?? '').includes('使用 TypeScript 严格模式'),
      );
      expect(String(rulesNotice.params?.text)).toContain('AGENTS.md');

      // 先跑一轮对话写入历史，再导出 Markdown
      client.send({ kind: 'send', prompt: '记录一下这次对话' });
      await client.waitFor((m) => m.kind === 'event' && m.method === 'session.ended');

      client.send({ kind: 'history.export', sessionId: sid });
      const exported = await client.waitFor(
        (m) => m.kind === 'event' && m.method === 'history.exported',
      );
      expect(exported.params?.filename).toBe(`codehelm-${sid}.md`);
      const md = String(exported.params?.content ?? '');
      expect(md).toContain(`\`${sid}\``);
      expect(md).toContain('## 用户');
      expect(md).toContain('记录一下这次对话');
      expect(md).toContain('## 助手');
    } finally {
      await client.close();
    }
  });
});
