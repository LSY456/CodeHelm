'use strict';

/**
 * 独立本地 Web 工作台端到端冒烟测试（零新增依赖、不依赖 VSCode）。
 *
 * 覆盖：
 *  - 子进程拉起 `out/web/server.js --fake-model --agent real` 并捕获端口与一次性链接
 *  - 一次性 bootstrap 票据换取 HttpOnly + SameSite=Strict Cookie（302 重定向）
 *  - 重放票据与未认证请求拦截（401）
 *  - DNS-Rebinding 防护：非法 Host 返回 403
 *  - 静态资源与严格 CSP：GET / 与 GET /workbench.js 返回 200，校验 CSP、内联样式与工作台 DOM 锚点
 *  - WebSocket 三重门禁（无 Cookie / 非法 Origin 被拒）与完整业务闭环：
 *    ready -> init、web.services.status、web.verify.run、web.fs.list、
 *    send -> session.started + message.delta + session.ended、web.trace.export
 *  - 优雅退出与 Windows 句柄安全清理
 *
 * 运行：node scripts/smokeWeb.js（或 npm run smoke:web）
 */
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const WEB_SERVER_SCRIPT = path.join(ROOT, 'out', 'web', 'server.js');

let failures = 0;

/**
 * @param {unknown} cond
 * @param {string} msg
 * @param {unknown} [actual]
 */
function assert(cond, msg, actual) {
  if (!cond) {
    failures++;
    console.error(
      '  FAIL: ' + msg + (actual === undefined ? '' : `（实际：${String(actual).slice(0, 400)}）`),
    );
  } else {
    console.log('  ok:   ' + msg);
  }
}

/**
 * @param {string} title
 */
function section(title) {
  console.log('\n== ' + title + ' ==');
}

/**
 * 发起不自动跟随重定向的原生 HTTP GET 请求（允许自定义 Host 头以验证 DNS-Rebinding 防护）。
 *
 * @param {{ port: number; reqPath: string; headers?: Record<string, string> }} opts
 * @returns {Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }>}
 */
function httpGet(opts) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: opts.reqPath,
        method: 'GET',
        headers: opts.headers ?? {},
      },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.setTimeout(8000, () => {
      req.destroy(new Error(`HTTP GET ${opts.reqPath} 超时`));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * 启动独立 Web 工作台子进程，并等待 stdout 同时输出 `CODEHELM_DAEMON_PORT=` 与 `CODEHELM_WEB_URL=`。
 *
 * @param {string} workspaceDir
 * @returns {Promise<{ child: import('child_process').ChildProcess; daemonPort: number; bootstrapUrl: string }>}
 */
function startWebServer(workspaceDir) {
  const child = spawn(
    process.execPath,
    [WEB_SERVER_SCRIPT, '--workspace', workspaceDir, '--fake-model', '--agent', 'real'],
    {
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );

  return new Promise((resolve, reject) => {
    let stdoutBuf = '';
    let stderrBuf = '';
    let daemonPort = 0;
    let bootstrapUrl = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(
        new Error(
          `等待 CODEHELM_DAEMON_PORT / CODEHELM_WEB_URL 超时（15s）\nstdout:\n${stdoutBuf}\nstderr:\n${stderrBuf}`,
        ),
      );
    }, 15_000);

    const checkReady = () => {
      if (settled) return;
      if (!daemonPort) {
        const mPort = stdoutBuf.match(/CODEHELM_DAEMON_PORT=(\d+)/);
        if (mPort) daemonPort = Number(mPort[1]);
      }
      if (!bootstrapUrl) {
        const mUrl = stdoutBuf.match(/CODEHELM_WEB_URL=(http:\/\/127\.0\.0\.1:\d+\/\S+)/);
        if (mUrl) bootstrapUrl = mUrl[1].trim();
      }
      if (daemonPort > 0 && bootstrapUrl) {
        settled = true;
        clearTimeout(timer);
        resolve({ child, daemonPort, bootstrapUrl });
      }
    };

    child.stdout?.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      checkReady();
    });
    child.stderr?.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new Error(
          `Web 服务子进程提前退出（code=${code}, signal=${signal}）\nstdout:\n${stdoutBuf}\nstderr:\n${stderrBuf}`,
        ),
      );
    });
  });
}

/**
 * 断言 WebSocket 握手必须失败（被三重门禁拒绝）。
 *
 * @param {string} url
 * @param {WebSocket.ClientOptions} opts
 * @param {string} label
 * @returns {Promise<void>}
 */
function expectWsRejected(url, opts, label) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, opts);
    let done = false;
    const finish = (ok, detail) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      assert(ok, label, detail);
      resolve();
    };
    const timer = setTimeout(() => {
      ws.terminate();
      finish(false, '握手超时未拒绝');
    }, 6000);
    ws.on('open', () => {
      ws.close();
      finish(false, '意外连接成功');
    });
    ws.on('unexpected-response', (_req, res) => {
      const code = res.statusCode ?? 0;
      res.resume();
      finish(code === 401 || code === 403, `status=${code}`);
    });
    ws.on('error', () => {
      finish(true);
    });
    ws.on('close', () => {
      finish(true);
    });
  });
}

/**
 * 建立受认证 WebSocket 连接并附带消息缓冲/按谓词等待辅助方法。
 *
 * @param {string} url
 * @param {WebSocket.ClientOptions} opts
 * @returns {Promise<{
 *   ws: WebSocket;
 *   send: (payload: Record<string, unknown>) => void;
 *   waitFor: (pred: (msg: any) => boolean, desc: string, timeoutMs?: number) => Promise<any>;
 *   messages: any[];
 * }>}
 */
function connectWebClient(url, opts) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, opts);
    /** @type {any[]} */
    const messages = [];
    /** @type {Array<{ pred: (msg: any) => boolean; resolve: (msg: any) => void;
     *   reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>} */
    const waiters = [];

    const connectTimer = setTimeout(() => {
      ws.terminate();
      reject(new Error('WebSocket 连接超时（8s）'));
    }, 8000);

    ws.on('message', (data) => {
      /** @type {any} */
      let parsed;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        return;
      }
      messages.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(parsed)) {
          const w = waiters[i];
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(parsed);
        }
      }
    });

    ws.on('open', () => {
      clearTimeout(connectTimer);
      resolve({
        ws,
        messages,
        send(payload) {
          ws.send(JSON.stringify(payload));
        },
        waitFor(pred, desc, timeoutMs = 15_000) {
          const existing = messages.find(pred);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const idx = waiters.findIndex((w) => w.resolve === res);
              if (idx >= 0) waiters.splice(idx, 1);
              rej(new Error(`等待消息超时（${timeoutMs}ms）：${desc}`));
            }, timeoutMs);
            waiters.push({ pred, resolve: res, reject: rej, timer });
          });
        },
      });
    });

    ws.on('error', (err) => {
      clearTimeout(connectTimer);
      reject(err);
    });
  });
}

/**
 * 优雅终止子进程并等待退出，避免 Windows 下句柄残留导致临时目录清理失败。
 *
 * @param {import('child_process').ChildProcess | null} child
 * @returns {Promise<void>}
 */
async function stopChild(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      clearTimeout(hardTimer);
      resolve();
    };
    child.once('exit', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    const forceTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }, 3000);
    const hardTimer = setTimeout(finish, 6000);
  });
}

async function main() {
  if (!fs.existsSync(WEB_SERVER_SCRIPT)) {
    throw new Error(`未找到构建产物 ${WEB_SERVER_SCRIPT}，请先运行 npm run build`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-smoke-web-'));
  /** @type {import('child_process').ChildProcess | null} */
  let child = null;
  /** @type {WebSocket | null} */
  let activeWs = null;

  try {
    // 准备临时工作区：源文件 + 安全可一键验证的 .codehelm/harness.json + 声明式钩子 .codehelm/hooks.json
    fs.writeFileSync(
      path.join(tmpDir, 'hello.ts'),
      "export const greeting = 'hello from smokeWeb';\n",
      'utf8',
    );
    fs.mkdirSync(path.join(tmpDir, '.codehelm'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.codehelm', 'harness.json'),
      JSON.stringify({ verify: { check: 'node --version' } }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpDir, '.codehelm', 'hooks.json'),
      JSON.stringify(
        {
          hooks: [{ name: 'after-check', event: 'afterTool', command: 'node --version' }],
        },
        null,
        2,
      ),
      'utf8',
    );

    section('1. 启动独立 Web 工作台进程');
    const started = await startWebServer(tmpDir);
    child = started.child;
    const parsedBootstrap = new URL(started.bootstrapUrl);
    const webPort = Number(parsedBootstrap.port);
    const validHost = `127.0.0.1:${webPort}`;
    const validOrigin = `http://127.0.0.1:${webPort}`;

    assert(started.daemonPort > 0, `捕获 CODEHELM_DAEMON_PORT=${started.daemonPort}`);
    assert(
      webPort > 0 && Boolean(parsedBootstrap.searchParams.get('ticket')),
      `捕获 CODEHELM_WEB_URL（port=${webPort}）`,
      started.bootstrapUrl,
    );

    section('2. 一次性 bootstrap 票据与重放/DNS-Rebinding 防护');
    const bootstrapPath = `${parsedBootstrap.pathname}${parsedBootstrap.search}`;
    const ticketRes = await httpGet({
      port: webPort,
      reqPath: bootstrapPath,
      headers: { Host: validHost },
    });
    const rawSetCookie = ticketRes.headers['set-cookie'];
    const setCookieLine = Array.isArray(rawSetCookie) ? (rawSetCookie[0] ?? '') : '';
    assert(ticketRes.statusCode === 302, '一次性票据返回 302 重定向', ticketRes.statusCode);
    assert(ticketRes.headers.location === '/', '302 Location 指向 /', ticketRes.headers.location);
    assert(
      setCookieLine.includes('codehelm_sid=') &&
        /HttpOnly/i.test(setCookieLine) &&
        /SameSite=Strict/i.test(setCookieLine),
      'Set-Cookie 含 codehelm_sid、HttpOnly 与 SameSite=Strict',
      setCookieLine,
    );
    const cookieHeader = setCookieLine.split(';')[0].trim();

    const replayRes = await httpGet({
      port: webPort,
      reqPath: bootstrapPath,
      headers: { Host: validHost },
    });
    assert(
      replayRes.statusCode === 401 || replayRes.statusCode === 403,
      '重放一次性票据被拦截（401/403）',
      replayRes.statusCode,
    );

    const noCookieIndexRes = await httpGet({
      port: webPort,
      reqPath: '/',
      headers: { Host: validHost },
    });
    assert(
      noCookieIndexRes.statusCode === 401,
      '无 Cookie 访问 GET / 返回 401',
      noCookieIndexRes.statusCode,
    );

    const evilHostRes = await httpGet({
      port: webPort,
      reqPath: '/',
      headers: { Host: 'evil.example.com', Cookie: cookieHeader },
    });
    assert(
      evilHostRes.statusCode === 403,
      'DNS-Rebinding 防护：Host=evil.example.com 返回 403',
      evilHostRes.statusCode,
    );

    section('3. 静态资源与严格 CSP');
    const indexRes = await httpGet({
      port: webPort,
      reqPath: '/',
      headers: { Host: validHost, Cookie: cookieHeader },
    });
    const csp = String(indexRes.headers['content-security-policy'] ?? '');
    assert(indexRes.statusCode === 200, '携带会话 Cookie 请求 GET / 返回 200', indexRes.statusCode);
    assert(
      csp.includes("default-src 'none'") &&
        csp.includes("script-src 'nonce-") &&
        csp.includes("style-src 'nonce-") &&
        csp.includes("frame-ancestors 'none'") &&
        csp.includes(`connect-src ws://127.0.0.1:${webPort}`),
      'GET / 响应头含严格 Content-Security-Policy',
      csp,
    );
    assert(
      indexRes.body.includes('<style nonce=') && indexRes.body.includes('.wb-shell'),
      'GET / 正文已内联 workbench.css 样式（无独立 /workbench.css 外链）',
    );
    assert(
      indexRes.body.includes('wb-shell') &&
        indexRes.body.includes('wb-todo-bar') &&
        indexRes.body.includes('wb-pane-ops') &&
        indexRes.body.includes('wb-active-sessions-section') &&
        indexRes.body.includes('wb-btn-new-concurrent'),
      'GET / 正文含工作台核心锚点（wb-shell / wb-todo-bar / wb-pane-ops / wb-active-sessions-section）',
    );

    const jsRes = await httpGet({
      port: webPort,
      reqPath: '/workbench.js',
      headers: { Host: validHost, Cookie: cookieHeader },
    });
    assert(
      jsRes.statusCode === 200 &&
        String(jsRes.headers['content-type'] ?? '').includes('javascript') &&
        jsRes.body.length > 1000,
      `携带会话 Cookie 请求 GET /workbench.js 返回 200（${jsRes.body.length} bytes）`,
      `${jsRes.statusCode} ${jsRes.headers['content-type']}`,
    );

    section('4. WebSocket 三重门禁与业务全链路');
    const wsUrl = `ws://127.0.0.1:${webPort}/ws`;
    await expectWsRejected(
      wsUrl,
      { headers: { Host: validHost, Origin: validOrigin } },
      '无 Cookie 的 WebSocket 升级被拒绝',
    );
    await expectWsRejected(
      wsUrl,
      { headers: { Host: validHost, Origin: 'http://evil.example.com', Cookie: cookieHeader } },
      '非法 Origin 的 WebSocket 升级被拒绝',
    );

    const client = await connectWebClient(wsUrl, {
      headers: { Host: validHost, Origin: validOrigin, Cookie: cookieHeader },
    });
    activeWs = client.ws;
    assert(true, '携带合法 Host + Origin + Cookie 连接 WebSocket 成功');

    // 4.1 ready -> init
    client.send({ kind: 'ready' });
    const initMsg = await client.waitFor((m) => m.kind === 'init', 'init');
    assert(
      initMsg.state?.connected === true &&
        initMsg.state?.isWebWorkbench === true &&
        path.resolve(String(initMsg.state?.workspaceRoot ?? '')) === path.resolve(tmpDir),
      'ready -> init 返回 connected=true, isWebWorkbench=true 且 workspaceRoot 匹配',
      JSON.stringify(initMsg.state),
    );

    // 4.2 web.services.status
    client.send({ kind: 'web.services.status' });
    const servicesMsg = await client.waitFor(
      (m) => m.kind === 'event' && m.method === 'web.services.status',
      'web.services.status',
    );
    const daemonServices = Array.isArray(servicesMsg.params?.daemonServices)
      ? servicesMsg.params.daemonServices
      : [];
    const verifyCommands = Array.isArray(servicesMsg.params?.verifyCommands)
      ? servicesMsg.params.verifyCommands
      : [];
    const registeredHooks = Array.isArray(servicesMsg.params?.registeredHooks)
      ? servicesMsg.params.registeredHooks
      : [];
    const declarativeHooks = servicesMsg.params?.declarativeHooks;
    assert(
      servicesMsg.params?.liveRegistry === true && daemonServices.length >= 6,
      `web.services.status 返回 liveRegistry=true 且 daemonServices.length=${daemonServices.length} (>=6)`,
      JSON.stringify({
        liveRegistry: servicesMsg.params?.liveRegistry,
        count: daemonServices.length,
      }),
    );
    assert(
      verifyCommands.some((v) => v.name === 'check' && v.command === 'node --version'),
      'web.services.status 正确加载 .codehelm/harness.json 中的 verify.check',
      JSON.stringify(verifyCommands),
    );
    assert(
      declarativeHooks?.count === 1 && registeredHooks.includes('after-check'),
      'web.services.status 返回 declarativeHooks.count === 1 且 registeredHooks 含 after-check',
      JSON.stringify({ declarativeHooks, registeredHooks }),
    );

    // 4.3 web.verify.run（验证安全命令可直跑）
    client.send({ kind: 'web.verify.run', checks: ['check'] });
    const verifyResMsg = await client.waitFor(
      (m) => m.kind === 'event' && m.method === 'web.verify.result',
      'web.verify.result',
    );
    assert(
      verifyResMsg.params?.ok === true &&
        Array.isArray(verifyResMsg.params?.results) &&
        verifyResMsg.params.results[0]?.name === 'check',
      'web.verify.run 执行安全校验命令 check 成功',
      JSON.stringify(verifyResMsg.params),
    );

    // 4.4 web.fs.list
    client.send({ kind: 'web.fs.list', dir: '' });
    const fsListMsg = await client.waitFor(
      (m) => m.kind === 'event' && m.method === 'web.fs.listed',
      'web.fs.listed',
    );
    const entries = Array.isArray(fsListMsg.params?.entries) ? fsListMsg.params.entries : [];
    assert(
      entries.some((e) => e.name === 'hello.ts' && e.kind === 'file'),
      'web.fs.list 返回工作区文件列表包含 hello.ts',
      JSON.stringify(entries),
    );

    // 4.5 send -> session.started + message.delta + session.ended
    client.send({ kind: 'send', prompt: '你好，请简短回复' });
    const startedEv = await client.waitFor(
      (m) => m.kind === 'event' && m.method === 'session.started',
      'session.started',
    );
    const deltaEv = await client.waitFor(
      (m) =>
        m.kind === 'event' &&
        m.method === 'message.delta' &&
        typeof m.params?.delta === 'string' &&
        m.params.delta.length > 0,
      'message.delta',
    );
    const endedEv = await client.waitFor(
      (m) => m.kind === 'event' && m.method === 'session.ended',
      'session.ended',
    );
    assert(
      Boolean(startedEv) && Boolean(deltaEv?.params?.delta) && Boolean(endedEv),
      'send 走完 session.started -> message.delta -> session.ended 完整会话流',
    );

    // 4.6 web.trace.export
    client.send({ kind: 'web.trace.export', format: 'markdown' });
    const traceMsg = await client.waitFor(
      (m) => m.kind === 'event' && m.method === 'web.trace.exported',
      'web.trace.exported',
    );
    assert(
      traceMsg.params?.format === 'markdown' &&
        typeof traceMsg.params?.filename === 'string' &&
        traceMsg.params.filename.endsWith('.md') &&
        typeof traceMsg.params?.content === 'string' &&
        traceMsg.params.content.length > 0,
      `web.trace.export 返回 markdown 轨迹导出（${traceMsg.params?.filename}）`,
      JSON.stringify({
        format: traceMsg.params?.format,
        filename: traceMsg.params?.filename,
        len: traceMsg.params?.content?.length,
      }),
    );

    // 4.7 并发多会话回归：create 会话 B -> switch 切回会话 A -> close 关闭会话 B
    const sessionA = typeof initMsg.state?.sessionId === 'string' ? initMsg.state.sessionId : '';
    assert(Boolean(sessionA), `初始会话 A 已就绪（${sessionA}）`, initMsg.state?.sessionId);

    const seenBeforeCreate = new Set(client.messages);
    client.send({ kind: 'web.sessions.create' });
    const createdSessionsMsg = await client.waitFor(
      (m) =>
        !seenBeforeCreate.has(m) &&
        m.kind === 'event' &&
        m.method === 'web.sessions.updated' &&
        Array.isArray(m.params?.sessions) &&
        m.params.sessions.length >= 2 &&
        typeof m.params?.currentSessionId === 'string' &&
        m.params.currentSessionId !== sessionA,
      'web.sessions.updated (create)',
    );
    const sessionB = String(createdSessionsMsg.params.currentSessionId);
    const countAfterCreate = createdSessionsMsg.params.sessions.length;
    assert(
      countAfterCreate >= 2 && sessionB !== sessionA,
      `web.sessions.create 创建并发会话 B（sessions.length=${countAfterCreate}, B=${sessionB}）`,
      JSON.stringify(createdSessionsMsg.params),
    );

    const seenBeforeSwitch = new Set(client.messages);
    client.send({ kind: 'web.sessions.switch', sessionId: sessionA });
    const switchedSessionsMsg = await client.waitFor(
      (m) =>
        !seenBeforeSwitch.has(m) &&
        m.kind === 'event' &&
        m.method === 'web.sessions.updated' &&
        m.params?.currentSessionId === sessionA,
      'web.sessions.updated (switch back to A)',
    );
    assert(
      switchedSessionsMsg.params?.currentSessionId === sessionA &&
        Array.isArray(switchedSessionsMsg.params?.sessions) &&
        switchedSessionsMsg.params.sessions.some((s) => s.sessionId === sessionB),
      `web.sessions.switch 成功切回会话 A（currentSessionId=${switchedSessionsMsg.params?.currentSessionId}）`,
      JSON.stringify(switchedSessionsMsg.params),
    );

    const seenBeforeClose = new Set(client.messages);
    client.send({ kind: 'web.sessions.close', sessionId: sessionB });
    const closedSessionsMsg = await client.waitFor(
      (m) =>
        !seenBeforeClose.has(m) &&
        m.kind === 'event' &&
        m.method === 'web.sessions.updated' &&
        Array.isArray(m.params?.sessions) &&
        m.params.sessions.length === countAfterCreate - 1 &&
        !m.params.sessions.some((s) => s.sessionId === sessionB),
      'web.sessions.updated (close B)',
    );
    assert(
      closedSessionsMsg.params?.currentSessionId === sessionA &&
        closedSessionsMsg.params.sessions.length === countAfterCreate - 1,
      `web.sessions.close 关闭会话 B 并回落列表（sessions.length=${closedSessionsMsg.params.sessions.length}）`,
      JSON.stringify(closedSessionsMsg.params),
    );

    section('5. 优雅退出与清理');
    activeWs.close();
    activeWs = null;
    await stopChild(child);
    child = null;
    assert(true, '关闭 WebSocket 并优雅终止独立 Web 子进程');
  } finally {
    if (activeWs) {
      try {
        activeWs.terminate();
      } catch {
        /* ignore */
      }
    }
    await stopChild(child);
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  if (failures > 0) {
    console.error(`\n[smoke:web] FAILED (${failures} failures)`);
    process.exit(1);
  }
  console.log('\n[smoke:web] ALL PASSED');
}

main().catch((err) => {
  console.error('\n[smoke:web] FATAL:', err instanceof Error ? err.stack || err.message : err);
  process.exit(1);
});
