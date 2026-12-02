import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  buildWebCsp,
  isAllowedLoopbackHost,
  isAllowedWebOrigin,
  parseCookie,
  startWebGateway,
  timingSafeEqualStr,
  WebGatewayHandle,
} from './webGateway';

interface RawHttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function httpGet(
  port: number,
  reqPath: string,
  headers: Record<string, string> = {},
): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function connectWs(
  port: number,
  headers: Record<string, string> = {},
): Promise<{ ok: true; ws: WebSocket } | { ok: false; statusCode?: number; error: Error }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    let settled = false;
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      ws.terminate();
      if (settled) return;
      settled = true;
      resolve({
        ok: false,
        statusCode: res.statusCode,
        error: new Error(`Unexpected server response: ${res.statusCode}`),
      });
    });
    ws.once('open', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, ws });
    });
    ws.once('error', (error) => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, error });
    });
  });
}

describe('webGateway 纯安全守卫函数', () => {
  describe('isAllowedLoopbackHost', () => {
    it('放行严格的回环 Host（含 localhost 大小写不敏感）', () => {
      expect(isAllowedLoopbackHost('127.0.0.1:4321', 4321)).toBe(true);
      expect(isAllowedLoopbackHost('localhost:4321', 4321)).toBe(true);
      expect(isAllowedLoopbackHost('LOCALHOST:4321', 4321)).toBe(true);
      expect(isAllowedLoopbackHost('LocalHost:4321', 4321)).toBe(true);
      expect(isAllowedLoopbackHost('[::1]:4321', 4321)).toBe(true);
    });

    it('拒绝外域、端口不匹配、空值与畸形 Host（防 DNS Rebinding）', () => {
      expect(isAllowedLoopbackHost(undefined, 4321)).toBe(false);
      expect(isAllowedLoopbackHost('', 4321)).toBe(false);
      expect(isAllowedLoopbackHost('127.0.0.1', 4321)).toBe(false);
      expect(isAllowedLoopbackHost('localhost', 4321)).toBe(false);
      expect(isAllowedLoopbackHost('127.0.0.1:4322', 4321)).toBe(false);
      expect(isAllowedLoopbackHost('localhost:9999', 4321)).toBe(false);
      expect(isAllowedLoopbackHost('evil.com:4321', 4321)).toBe(false);
      expect(isAllowedLoopbackHost('localhost.evil.com:4321', 4321)).toBe(false);
      expect(isAllowedLoopbackHost('127.0.0.1.nip.io:4321', 4321)).toBe(false);
      expect(isAllowedLoopbackHost('0.0.0.0:4321', 4321)).toBe(false);
      expect(isAllowedLoopbackHost(' 127.0.0.1:4321', 4321)).toBe(false);
      expect(isAllowedLoopbackHost('127.0.0.1:4321 ', 4321)).toBe(false);
      expect(isAllowedLoopbackHost('127.0.0.1:4321', 0)).toBe(false);
      expect(isAllowedLoopbackHost('127.0.0.1:4321', 70000)).toBe(false);
    });
  });

  describe('isAllowedWebOrigin', () => {
    it('放行严格的回环 HTTP Origin', () => {
      expect(isAllowedWebOrigin('http://127.0.0.1:4321', 4321)).toBe(true);
      expect(isAllowedWebOrigin('http://localhost:4321', 4321)).toBe(true);
      expect(isAllowedWebOrigin('http://[::1]:4321', 4321)).toBe(true);
    });

    it('拒绝空 Origin、https、外域与端口不匹配（防 CSWSH）', () => {
      expect(isAllowedWebOrigin(undefined, 4321)).toBe(false);
      expect(isAllowedWebOrigin('', 4321)).toBe(false);
      expect(isAllowedWebOrigin('null', 4321)).toBe(false);
      expect(isAllowedWebOrigin('https://127.0.0.1:4321', 4321)).toBe(false);
      expect(isAllowedWebOrigin('https://localhost:4321', 4321)).toBe(false);
      expect(isAllowedWebOrigin('http://127.0.0.1:4322', 4321)).toBe(false);
      expect(isAllowedWebOrigin('http://127.0.0.1:4321/', 4321)).toBe(false);
      expect(isAllowedWebOrigin('http://evil.com:4321', 4321)).toBe(false);
      expect(isAllowedWebOrigin('http://localhost.evil.com:4321', 4321)).toBe(false);
      expect(isAllowedWebOrigin('ws://127.0.0.1:4321', 4321)).toBe(false);
      expect(isAllowedWebOrigin('http://127.0.0.1:4321', 0)).toBe(false);
    });
  });

  describe('parseCookie', () => {
    it('正确解析单个与多个 Cookie', () => {
      expect(parseCookie('codehelm_sid=abc123', 'codehelm_sid')).toBe('abc123');
      expect(parseCookie('foo=1; codehelm_sid=xyz789; bar=2', 'codehelm_sid')).toBe('xyz789');
      expect(parseCookie('a=1; token=val=with=equals', 'token')).toBe('val=with=equals');
      expect(parseCookie('  codehelm_sid = spaced_val ; other=1', 'codehelm_sid')).toBe(
        'spaced_val',
      );
    });

    it('缺失键、前缀碰撞与空头返回 undefined', () => {
      expect(parseCookie(undefined, 'codehelm_sid')).toBeUndefined();
      expect(parseCookie('', 'codehelm_sid')).toBeUndefined();
      expect(parseCookie('codehelm_sid=abc', '')).toBeUndefined();
      expect(
        parseCookie('my_codehelm_sid=abc; codehelm_sid_2=def', 'codehelm_sid'),
      ).toBeUndefined();
      expect(
        parseCookie('malformed_entry_without_eq', 'malformed_entry_without_eq'),
      ).toBeUndefined();
    });
  });

  describe('timingSafeEqualStr', () => {
    it('相同字符串返回 true，不等、不同长度或空串返回 false', () => {
      expect(timingSafeEqualStr('secret-token-123', 'secret-token-123')).toBe(true);
      expect(timingSafeEqualStr('中文令牌', '中文令牌')).toBe(true);
      expect(timingSafeEqualStr('secret-token-123', 'secret-token-124')).toBe(false);
      expect(timingSafeEqualStr('short', 'longer')).toBe(false);
      expect(timingSafeEqualStr('', '')).toBe(false);
      expect(timingSafeEqualStr('abc', '')).toBe(false);
      expect(timingSafeEqualStr('', 'abc')).toBe(false);
    });
  });

  describe('buildWebCsp', () => {
    it('生成包含回环 connect-src 与严格指令的 CSP', () => {
      const csp = buildWebCsp('testnonce123', 8765);
      expect(csp).toBe(
        "default-src 'none'; img-src data:; style-src 'nonce-testnonce123'; script-src 'nonce-testnonce123'; connect-src ws://127.0.0.1:8765 ws://localhost:8765 ws://[::1]:8765; base-uri 'none'; frame-ancestors 'none'",
      );
    });
  });
});

describe('startWebGateway 本地 HTTP/WS 集成测试', () => {
  const handles: WebGatewayHandle[] = [];
  const tempDirs: string[] = [];

  function createTempMedia(bodyTag = '<body>'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-webgw-'));
    tempDirs.push(dir);
    const html = [
      '<!doctype html>',
      '<html>',
      '  <head>',
      '    <meta',
      '      http-equiv="Content-Security-Policy"',
      "      content=\"default-src 'none'; style-src 'nonce-__NONCE__' __CSP_SOURCE__; script-src 'nonce-__NONCE__'; img-src data:;\"",
      '    />',
      '    <style nonce="__NONCE__">__CSS__</style>',
      '  </head>',
      `  ${bodyTag}`,
      '    <div id="app">ok</div>',
      '    <script nonce="__NONCE__" src="__JS_URI__"></script>',
      '  </body>',
      '</html>',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'webview.html'), html, 'utf8');
    fs.writeFileSync(path.join(dir, 'webview.css'), 'body { color: #fff; }', 'utf8');
    fs.writeFileSync(path.join(dir, 'webview.js'), 'console.log("codehelm-web-ready");', 'utf8');
    return dir;
  }

  afterEach(async () => {
    while (handles.length > 0) {
      const h = handles.pop();
      if (h) await h.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('完整校验 Host 防护、一次性票据换 Cookie、HTML/JS 下发与 WS 三重门禁', async () => {
    const mediaDir = createTempMedia();
    const serverClients: WebSocket[] = [];
    const gw = await startWebGateway({
      mediaDir,
      onClient: (ws) => {
        serverClients.push(ws);
        ws.on('message', (data) => ws.send(`echo:${data.toString()}`));
      },
    });
    handles.push(gw);

    expect(gw.port).toBeGreaterThan(0);
    expect(gw.url).toBe(`http://127.0.0.1:${gw.port}/`);
    expect(gw.bootstrapUrl).toMatch(
      new RegExp(`^http://127\\.0\\.0\\.1:${gw.port}/\\?ticket=[0-9a-f]{48}$`),
    );

    const validHost = `127.0.0.1:${gw.port}`;

    // 1. 伪造 Host 返回 403 空响应
    const badHostRoot = await httpGet(gw.port, '/', { Host: `evil.com:${gw.port}` });
    expect(badHostRoot.status).toBe(403);
    expect(badHostRoot.body).toBe('');

    const badHostJs = await httpGet(gw.port, '/webview.js', { Host: `evil.com:${gw.port}` });
    expect(badHostJs.status).toBe(403);
    expect(badHostJs.body).toBe('');

    // 2. 无 Cookie 访问 / 和 /webview.js 均返回 401
    const unauthRoot = await httpGet(gw.port, '/', { Host: validHost });
    expect(unauthRoot.status).toBe(401);
    expect(unauthRoot.body).toContain('一次性链接');

    const unauthJs = await httpGet(gw.port, '/webview.js', { Host: validHost });
    expect(unauthJs.status).toBe(401);

    // 3. 未知路径返回 404 空响应
    const notFound = await httpGet(gw.port, '/nonexistent', { Host: validHost });
    expect(notFound.status).toBe(404);
    expect(notFound.body).toBe('');

    // 4. 有效 bootstrapUrl 换取一次性 Cookie（302 + HttpOnly; SameSite=Strict）
    const ticketPath = new URL(gw.bootstrapUrl).pathname + new URL(gw.bootstrapUrl).search;
    const bootstrapRes = await httpGet(gw.port, ticketPath, { Host: validHost });
    expect(bootstrapRes.status).toBe(302);
    expect(bootstrapRes.headers.location).toBe('/');
    expect(bootstrapRes.headers['cache-control']).toBe('no-store');
    const setCookieHeader = bootstrapRes.headers['set-cookie'];
    expect(Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader).toContain(
      'HttpOnly; SameSite=Strict; Path=/',
    );
    const rawSetCookie = Array.isArray(setCookieHeader)
      ? setCookieHeader[0]
      : (setCookieHeader ?? '');
    const cookiePair = rawSetCookie.split(';')[0];
    expect(cookiePair).toMatch(/^codehelm_sid=[0-9a-f]{48}$/);

    // 5. 同一 ticket 二次访问（无 Cookie）被拒 401
    const replayNoCookie = await httpGet(gw.port, ticketPath, { Host: validHost });
    expect(replayNoCookie.status).toBe(401);

    // 6. 同一 ticket 二次访问（已带有效 Cookie）放行 302 至 /
    const replayWithCookie = await httpGet(gw.port, ticketPath, {
      Host: validHost,
      Cookie: cookiePair,
    });
    expect(replayWithCookie.status).toBe(302);
    expect(replayWithCookie.headers.location).toBe('/');

    // 7. 凭 Cookie 访问 / 返回 200，HTML 含 codehelm-web 与回环 connect-src
    const pageRes = await httpGet(gw.port, '/', { Host: validHost, Cookie: cookiePair });
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(pageRes.headers['x-content-type-options']).toBe('nosniff');
    expect(pageRes.headers['referrer-policy']).toBe('no-referrer');
    expect(pageRes.headers['cache-control']).toBe('no-store');
    expect(pageRes.headers['content-security-policy']).toContain(
      `connect-src ws://127.0.0.1:${gw.port} ws://localhost:${gw.port} ws://[::1]:${gw.port}`,
    );
    expect(pageRes.body).toContain('<body class="codehelm-web">');
    expect(pageRes.body).toContain(`connect-src ws://127.0.0.1:${gw.port}`);
    expect(pageRes.body).toContain('src="/webview.js"');

    // 8. 凭 Cookie 访问 /webview.js 返回 200 及脚本内容
    const jsRes = await httpGet(gw.port, '/webview.js', { Host: validHost, Cookie: cookiePair });
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers['content-type']).toBe('application/javascript; charset=utf-8');
    expect(jsRes.headers['x-content-type-options']).toBe('nosniff');
    expect(jsRes.headers['cache-control']).toBe('no-store');
    expect(jsRes.body).toContain('codehelm-web-ready');

    // 9. WS /ws 缺 Cookie 被拒
    const wsNoCookie = await connectWs(gw.port, {
      Origin: `http://127.0.0.1:${gw.port}`,
    });
    expect(wsNoCookie.ok).toBe(false);

    // 10. WS /ws 非法 Origin 被拒
    const wsBadOrigin = await connectWs(gw.port, {
      Origin: 'http://evil.com',
      Cookie: cookiePair,
    });
    expect(wsBadOrigin.ok).toBe(false);

    // 11. WS /ws 缺 Origin 被拒
    const wsNoOrigin = await connectWs(gw.port, {
      Cookie: cookiePair,
    });
    expect(wsNoOrigin.ok).toBe(false);

    // 12. WS /ws 伪造 Host 被拒
    const wsBadHost = await connectWs(gw.port, {
      Host: `evil.com:${gw.port}`,
      Origin: `http://127.0.0.1:${gw.port}`,
      Cookie: cookiePair,
    });
    expect(wsBadHost.ok).toBe(false);

    // 13. WS /ws 合法 Host + Origin + Cookie 连接成功并触发 onClient
    const wsOk = await connectWs(gw.port, {
      Origin: `http://127.0.0.1:${gw.port}`,
      Cookie: cookiePair,
    });
    expect(wsOk.ok).toBe(true);
    if (wsOk.ok) {
      const reply = await new Promise<string>((resolve) => {
        wsOk.ws.once('message', (data) => resolve(data.toString()));
        wsOk.ws.send('ping');
      });
      expect(reply).toBe('echo:ping');
      expect(serverClients.length).toBe(1);
      wsOk.ws.close();
    }
  });

  it('当 <body> 已有 class 属性时追加 codehelm-web 而非覆盖', async () => {
    const mediaDir = createTempMedia('<body class="dark-theme">');
    const gw = await startWebGateway({
      mediaDir,
      bootstrapToken: 'fixed-test-token',
      onClient: () => {},
    });
    handles.push(gw);

    const host = `127.0.0.1:${gw.port}`;
    const boot = await httpGet(gw.port, '/?ticket=fixed-test-token', { Host: host });
    expect(boot.status).toBe(302);
    const setCookie = Array.isArray(boot.headers['set-cookie'])
      ? boot.headers['set-cookie'][0]
      : (boot.headers['set-cookie'] ?? '');
    const cookiePair = setCookie.split(';')[0];

    const page = await httpGet(gw.port, '/', { Host: host, Cookie: cookiePair });
    expect(page.status).toBe(200);
    expect(page.body).toContain('<body class="dark-theme codehelm-web">');
  });
});
