/**
 * 本地 Web 安全网关（Spec 004）：仅监听 127.0.0.1，为浏览器客户端提供
 * 一次性票据换 HttpOnly Cookie、静态页面/脚本下发与三重门禁 WebSocket 升级。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { WebSocket, WebSocketServer } from 'ws';
import { renderWebviewHtml } from '../webviewHtml';

const COOKIE_NAME = 'codehelm_sid';

export interface WebGatewayOptions {
  port?: number;
  mediaDir: string;
  onClient: (ws: WebSocket) => void;
  bootstrapToken?: string;
}

export interface WebGatewayHandle {
  port: number;
  url: string;
  bootstrapUrl: string;
  close(): Promise<void>;
}

/** 校验端口是否为合法 TCP 端口号。 */
function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

/**
 * Host 白名单校验（防 DNS Rebinding）：
 * 仅放行 `127.0.0.1:<port>`、`localhost:<port>`（大小写不敏感）、`[::1]:<port>`。
 */
export function isAllowedLoopbackHost(host: string | undefined, port: number): boolean {
  if (!host || !isValidPort(port)) return false;
  const normalized = host.toLowerCase();
  return (
    normalized === `127.0.0.1:${port}` ||
    normalized === `localhost:${port}` ||
    normalized === `[::1]:${port}`
  );
}

/**
 * Origin 白名单校验（防 CSWSH）：
 * 仅放行 `http://127.0.0.1:<port>`、`http://localhost:<port>`、`http://[::1]:<port>`。
 */
export function isAllowedWebOrigin(origin: string | undefined, port: number): boolean {
  if (!origin || !isValidPort(port)) return false;
  return (
    origin === `http://127.0.0.1:${port}` ||
    origin === `http://localhost:${port}` ||
    origin === `http://[::1]:${port}`
  );
}

/** 从 HTTP `Cookie` 请求头解析指定键的值。 */
export function parseCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader || !name) return undefined;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return undefined;
}

/** 常量时间 UTF-8 字符串比对（空串或字节长度不等一律返回 false）。 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/** 构造独立浏览器页面的严格 CSP（仅允许回环 WS 连接与本页 nonce 样式/脚本）。 */
export function buildWebCsp(nonce: string, port: number): string {
  return (
    `default-src 'none'; ` +
    `img-src data:; ` +
    `style-src 'nonce-${nonce}'; ` +
    `script-src 'nonce-${nonce}'; ` +
    `connect-src ws://127.0.0.1:${port} ws://localhost:${port} ws://[::1]:${port}; ` +
    `base-uri 'none'; ` +
    `frame-ancestors 'none'`
  );
}

/** 给 `<body>` 注入指定 class；已有 class 属性则追加。 */
function injectBodyClass(html: string, className: string): string {
  return html.replace(/<body\b([^>]*)>/i, (_match, attrs: string) => {
    if (/\bclass\s*=\s*["']([^"']*)["']/i.test(attrs)) {
      return `<body${attrs.replace(
        /\bclass\s*=\s*(["'])([^"']*)\1/i,
        (_m, quote: string, existing: string) => {
          const trimmed = existing.trim();
          const next = trimmed ? `${trimmed} ${className}` : className;
          return `class=${quote}${next}${quote}`;
        },
      )}>`;
    }
    return `<body${attrs} class="${className}">`;
  });
}

export async function startWebGateway(opts: WebGatewayOptions): Promise<WebGatewayHandle> {
  const bootstrapToken = opts.bootstrapToken || crypto.randomBytes(24).toString('hex');
  const sessionCookie = crypto.randomBytes(24).toString('hex');
  let ticketUsed = false;
  let actualPort = opts.port ?? 0;

  const hasValidCookie = (req: http.IncomingMessage): boolean => {
    const sid = parseCookie(req.headers.cookie, COOKIE_NAME);
    return sid !== undefined && timingSafeEqualStr(sid, sessionCookie);
  };

  const server = http.createServer((req, res) => {
    void handleHttpRequest(req, res);
  });

  async function handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (!isAllowedLoopbackHost(req.headers.host, actualPort)) {
      res.writeHead(403);
      res.end();
      return;
    }

    if (req.method !== 'GET') {
      res.writeHead(404);
      res.end();
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(404);
      res.end();
      return;
    }

    if (parsedUrl.pathname === '/') {
      if (parsedUrl.searchParams.has('ticket')) {
        const ticket = parsedUrl.searchParams.get('ticket') ?? '';
        if (!ticketUsed && timingSafeEqualStr(ticket, bootstrapToken)) {
          ticketUsed = true;
          res.writeHead(302, {
            Location: '/',
            'Set-Cookie': `${COOKIE_NAME}=${sessionCookie}; HttpOnly; SameSite=Strict; Path=/`,
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        }
        if (hasValidCookie(req)) {
          res.writeHead(302, {
            Location: '/',
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        }
        res.writeHead(401, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end('认证失败：一次性访问链接无效或已使用，请通过启动输出中的一次性链接访问。');
        return;
      }

      if (!hasValidCookie(req)) {
        res.writeHead(401, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end('未认证：请通过启动输出中的一次性链接访问。');
        return;
      }

      try {
        const hasWorkbench =
          fs.existsSync(path.join(opts.mediaDir, 'index.html')) &&
          fs.existsSync(path.join(opts.mediaDir, 'workbench.css'));
        const htmlFile = hasWorkbench ? 'index.html' : 'webview.html';
        const cssFile = hasWorkbench ? 'workbench.css' : 'webview.css';
        const jsUri = hasWorkbench ? '/workbench.js' : '/webview.js';
        const [template, css] = await Promise.all([
          fs.promises.readFile(path.join(opts.mediaDir, htmlFile), 'utf8'),
          fs.promises.readFile(path.join(opts.mediaDir, cssFile), 'utf8'),
        ]);
        const nonce = crypto.randomBytes(16).toString('hex');
        const csp = buildWebCsp(nonce, actualPort);
        let html = renderWebviewHtml(template, {
          nonce,
          css,
          cspSource: `http://127.0.0.1:${actualPort}`,
          jsUri,
        });
        html = html.replace(
          /<meta\s+[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/i,
          `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
        );
        html = injectBodyClass(html, 'codehelm-web');

        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': csp,
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Cache-Control': 'no-store',
        });
        res.end(html);
      } catch {
        res.writeHead(500, { 'Cache-Control': 'no-store' });
        res.end();
      }
      return;
    }

    if (parsedUrl.pathname === '/webview.js' || parsedUrl.pathname === '/workbench.js') {
      if (!hasValidCookie(req)) {
        res.writeHead(401, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      try {
        const scriptName = parsedUrl.pathname === '/workbench.js' ? 'workbench.js' : 'webview.js';
        const js = await fs.promises.readFile(path.join(opts.mediaDir, scriptName), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        });
        res.end(js);
      } catch {
        res.writeHead(404, { 'Cache-Control': 'no-store' });
        res.end();
      }
      return;
    }

    res.writeHead(404);
    res.end();
  }

  const wss = new WebSocketServer({
    server,
    path: '/ws',
    verifyClient: (info: { origin: string; secure: boolean; req: http.IncomingMessage }) =>
      isAllowedLoopbackHost(info.req.headers.host, actualPort) &&
      isAllowedWebOrigin(info.req.headers.origin, actualPort) &&
      hasValidCookie(info.req),
  });

  wss.on('connection', (ws) => {
    opts.onClient(ws);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(opts.port ?? 0, '127.0.0.1');
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Web gateway failed to bind TCP port');
  }
  actualPort = addr.port;

  return {
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}/`,
    bootstrapUrl: `http://127.0.0.1:${actualPort}/?ticket=${bootstrapToken}`,
    close: async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
