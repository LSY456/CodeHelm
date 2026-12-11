/**
 * 独立本地 Web Harness 工作台真浏览器视觉回归与几何冒烟脚本（零新增依赖：Node 内置 + ws + CDP）。
 *
 * 启动真实 `out/web/server.js --fake-model --agent real` 与本地无头 Chrome/Edge，
 * 在 1440x900 视口下验证：
 *  1. 全程零 `console.error` 与零未捕获异常（`Runtime.exceptionThrown`）；
 *  2. 三栏布局几何有序不重叠、不超出视口、无横向溢出；
 *  3. 右栏 IDE 文件树单行高度（20–30px）、水平排列、无边框与懒加载缩进；
 *  4. 聊天框左上「添加工作区」浮层打开且边界在视口内；
 *  5. `Ctrl+K` 命令面板唤起、实时过滤与 `Escape` 关闭；
 *  6. 底部状态行 `#meta-bar` 同行对齐与 Commit Graph 执行迹线渲染；
 *  7. 「终端 & 服务」面板与深/浅双主题切换亮度对比。
 *
 * 用法：
 *   node scripts/smokeBrowser.js [--require]
 * 若本机未找到 Chrome/Edge/Chromium 且未传 `--require`，打印提示并退出码 0 优雅跳过。
 */
'use strict';

const cp = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const ROOT = path.resolve(__dirname, '..');
const WEB_SERVER_ENTRY = path.join(ROOT, 'out', 'web', 'server.js');
const REQUIRE_BROWSER = process.argv.includes('--require');

let failures = 0;

function check(cond, label, detail) {
  if (cond) {
    console.log(`  ok:   ${label}`);
  } else {
    failures++;
    console.error(`  FAIL: ${label}${detail ? ` (${detail})` : ''}`);
  }
}

function findChromiumBinary() {
  const envBin = process.env.CODEHELM_BROWSER_BIN || process.env.CHROME_PATH;
  if (envBin && fs.existsSync(envBin)) return envBin;

  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
          path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/microsoft-edge',
          ];

  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function killProcessTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  try {
    if (process.platform === 'win32' && proc.pid) {
      cp.execFileSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      proc.kill('SIGTERM');
    }
  } catch {
    try {
      proc.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
}

function httpGetJson(urlStr) {
  return new Promise((resolve, reject) => {
    http
      .get(urlStr, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (err) {
            reject(err);
          }
        });
      })
      .on('error', reject);
  });
}

function httpPutJson(urlStr) {
  return new Promise((resolve, reject) => {
    const req = http.request(urlStr, { method: 'PUT' }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function spawnWebServer(workspaceDir) {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(
      process.execPath,
      [WEB_SERVER_ENTRY, '--workspace', workspaceDir, '--fake-model', '--agent', 'real'],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    let stdout = '';
    let stderr = '';
    let daemonPort = 0;
    let webUrl = '';
    const timer = setTimeout(() => {
      killProcessTree(child);
      reject(new Error(`等待独立 Web 工作台启动超时\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 15_000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const mPort = /CODEHELM_DAEMON_PORT=(\d+)/.exec(stdout);
      const mUrl = /CODEHELM_WEB_URL=(http:\/\/[^\s]+)/.exec(stdout);
      if (mPort) daemonPort = Number(mPort[1]);
      if (mUrl) webUrl = mUrl[1].trim();
      if (daemonPort > 0 && webUrl) {
        clearTimeout(timer);
        resolve({ child, daemonPort, webUrl });
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (!webUrl) {
        reject(new Error(`Web 进程提前退出 code=${code}\nstderr:\n${stderr}`));
      }
    });
  });
}

function spawnHeadlessBrowser(bin, profileDir) {
  return new Promise((resolve, reject) => {
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--window-size=1440,900',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ];
    if (process.platform === 'linux') {
      args.push('--no-sandbox');
    }
    const child = cp.spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    const timer = setTimeout(() => {
      killProcessTree(child);
      reject(new Error(`等待无头浏览器 CDP 端口超时\nstderr:\n${stderr}`));
    }, 15_000);

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      const m = /DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/[^\s]+)/.exec(stderr);
      if (m) {
        clearTimeout(timer);
        resolve({ child, debugPort: Number(m[2]), browserWsUrl: m[1] });
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`无头浏览器提前退出 code=${code}\nstderr:\n${stderr}`));
    });
  });
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const listeners = new Map();

    ws.on('open', () => {
      resolve({
        send(method, params = {}) {
          return new Promise((res, rej) => {
            const id = nextId++;
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`CDP 请求超时: ${method}`));
            }, 15_000);
            pending.set(id, { res, rej, timer });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        on(event, fn) {
          if (!listeners.has(event)) listeners.set(event, []);
          listeners.get(event).push(fn);
        },
        close() {
          for (const entry of pending.values()) {
            clearTimeout(entry.timer);
            entry.rej(new Error('CDP 已关闭'));
          }
          pending.clear();
          if (ws.readyState === WebSocket.OPEN) ws.close();
        },
      });
    });

    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else entry.res(msg.result);
      } else if (msg.method && listeners.has(msg.method)) {
        for (const fn of listeners.get(msg.method)) {
          try {
            fn(msg.params);
          } catch {
            /* ignore listener error */
          }
        }
      }
    });

    ws.on('error', reject);
  });
}

async function evalJs(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    throw new Error(
      `页面脚本异常: ${res.exceptionDetails.text || JSON.stringify(res.exceptionDetails)}`,
    );
  }
  return res.result ? res.result.value : undefined;
}

async function waitForCondition(cdp, predicateExpr, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await evalJs(cdp, predicateExpr);
    if (val) return val;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`等待条件超时: ${predicateExpr.slice(0, 120)}`);
}

function parseRgbLuminance(rgbStr) {
  const m = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(String(rgbStr || ''));
  if (!m) return -1;
  return 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
}

async function main() {
  if (!fs.existsSync(WEB_SERVER_ENTRY)) {
    throw new Error(`缺少构建产物 ${WEB_SERVER_ENTRY}，请先运行 npm run build`);
  }

  const browserBin = findChromiumBinary();
  if (!browserBin) {
    const msg = '[smoke:browser] 未检测到本地 Chrome/Edge/Chromium 可执行文件';
    if (REQUIRE_BROWSER) {
      console.error(`${msg}（--require 模式视为失败）`);
      process.exit(1);
    }
    console.log(`${msg}，已优雅跳过（传 --require 可强制校验）`);
    return;
  }

  const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-smoke-browser-ws-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-smoke-browser-prof-'));
  fs.mkdirSync(path.join(tmpWorkspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(tmpWorkspace, '.codehelm'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpWorkspace, 'src', 'index.ts'),
    'export const hello = "world";\n',
    'utf8',
  );
  fs.writeFileSync(path.join(tmpWorkspace, 'README.md'), '# Demo Workspace\n', 'utf8');
  fs.writeFileSync(
    path.join(tmpWorkspace, '.codehelm', 'harness.json'),
    JSON.stringify({ verify: { check: 'node --version' } }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(tmpWorkspace, '.codehelm', 'hooks.json'),
    JSON.stringify({
      hooks: [{ name: 'after-check', event: 'afterTool', command: 'node --version' }],
    }),
    'utf8',
  );

  let serverChild;
  let browserChild;
  let cdp;

  try {
    console.log('\n== 1. 启动独立 Web 工作台与无头 Chromium ==');
    console.log(`  浏览器: ${browserBin}`);
    const srv = await spawnWebServer(tmpWorkspace);
    serverChild = srv.child;
    check(
      srv.daemonPort > 0 && srv.webUrl.startsWith('http://127.0.0.1:'),
      '独立 Web 工作台已就绪',
    );

    const br = await spawnHeadlessBrowser(browserBin, tmpProfile);
    browserChild = br.child;
    check(br.debugPort > 0, `无头浏览器 CDP 已监听 port=${br.debugPort}`);

    const pages = await httpGetJson(`http://127.0.0.1:${br.debugPort}/json/list`);
    let target = Array.isArray(pages) ? pages.find((p) => p.type === 'page') : null;
    if (!target) {
      target = await httpPutJson(`http://127.0.0.1:${br.debugPort}/json/new?about:blank`);
    }
    cdp = await connectCdp(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const consoleErrors = [];
    const pageExceptions = [];
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        const text = (params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        consoleErrors.push(text);
      }
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      const desc =
        params.exceptionDetails?.exception?.description ||
        params.exceptionDetails?.text ||
        'unknown exception';
      pageExceptions.push(desc);
    });

    console.log('\n== 2. 加载一次性登录页并等待 WebSocket 就绪 ==');
    await cdp.send('Page.navigate', { url: srv.webUrl });
    await waitForCondition(
      cdp,
      `Boolean(document.getElementById('status') && document.getElementById('status').textContent.includes('已连接'))`,
      12_000,
    );
    check(true, '浏览器完成 302 Cookie 换取、页面加载与 WebSocket 连接（「已连接」）');

    console.log('\n== 3. 三栏布局几何与无横向溢出校验 ==');
    const layout = await evalJs(
      cdp,
      `(() => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const overflowX = document.documentElement.scrollWidth > vw + 1;
        const rect = (id) => {
          const el = document.getElementById(id);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        return {
          vw,
          vh,
          overflowX,
          left: rect('wb-sidebar-left'),
          center: rect('wb-main-center'),
          right: rect('wb-sidebar-right'),
        };
      })()`,
    );
    check(!layout.overflowX, '视口 1440x900 无横向滚动条溢出');
    check(
      layout.left && layout.left.width >= 200 && layout.left.height >= 600,
      `左栏几何正常（${Math.round(layout.left?.width || 0)}x${Math.round(layout.left?.height || 0)}）`,
    );
    check(
      layout.center && layout.center.width >= 400 && layout.center.height >= 600,
      `中栏几何正常（${Math.round(layout.center?.width || 0)}x${Math.round(layout.center?.height || 0)}）`,
    );
    check(
      layout.right && layout.right.width >= 260 && layout.right.height >= 600,
      `右栏几何正常（${Math.round(layout.right?.width || 0)}x${Math.round(layout.right?.height || 0)}）`,
    );
    check(
      layout.left &&
        layout.center &&
        layout.right &&
        layout.left.right <= layout.center.left + 2 &&
        layout.center.right <= layout.right.left + 10 &&
        layout.right.right <= layout.vw + 2,
      '左/中/右三栏严格顺序排列、互不重叠且全部在视口内',
    );

    console.log('\n== 4. IDE 风格文件树单行排版与懒加载缩进 ==');
    await waitForCondition(
      cdp,
      `document.querySelectorAll('#wb-file-tree .wb-tree-row').length >= 2`,
      8_000,
    );
    const treeCheck = await evalJs(
      cdp,
      `(() => {
        const rows = Array.from(document.querySelectorAll('#wb-file-tree .wb-tree-row'));
        return rows.map((el) => {
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return {
            path: el.dataset.path,
            kind: el.dataset.kind,
            height: r.height,
            flexDirection: cs.flexDirection,
            borderTopWidth: cs.borderTopWidth,
            paddingLeft: parseFloat(cs.paddingLeft),
          };
        });
      })()`,
    );
    check(
      treeCheck.every(
        (r) =>
          r.height >= 18 &&
          r.height <= 30 &&
          r.flexDirection === 'row' &&
          r.borderTopWidth === '0px',
      ),
      `所有文件树节点均为单行无边框水平行（count=${treeCheck.length}, maxH=${Math.max(...treeCheck.map((r) => r.height))}px）`,
      JSON.stringify(treeCheck),
    );

    // 展开 src 文件夹，校验懒加载子节点缩进
    await evalJs(cdp, `document.querySelector('.wb-tree-dir[data-path="src"]').click()`);
    await waitForCondition(
      cdp,
      `Boolean(document.querySelector('.wb-tree-file[data-path="src/index.ts"]'))`,
      6_000,
    );
    const indentCheck = await evalJs(
      cdp,
      `(() => {
        const dir = document.querySelector('.wb-tree-dir[data-path="src"]');
        const child = document.querySelector('.wb-tree-file[data-path="src/index.ts"]');
        return {
          dirPad: parseFloat(getComputedStyle(dir).paddingLeft),
          childPad: parseFloat(getComputedStyle(child).paddingLeft),
          childH: child.getBoundingClientRect().height,
        };
      })()`,
    );
    check(
      indentCheck.childPad > indentCheck.dirPad && indentCheck.childH <= 30,
      `展开目录后子节点正确缩进且保持单行（dirPad=${indentCheck.dirPad}px -> childPad=${indentCheck.childPad}px, h=${indentCheck.childH}px）`,
    );

    console.log('\n== 5. 「添加工作区」浮层与 Ctrl+K 命令面板 ==');
    await evalJs(cdp, `document.getElementById('btn-add-workspace').click()`);
    const wsPop = await evalJs(
      cdp,
      `(() => {
        const pop = document.getElementById('workspace-popover');
        const r = pop.getBoundingClientRect();
        return { hidden: pop.hidden, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      })()`,
    );
    check(
      !wsPop.hidden &&
        wsPop.width >= 240 &&
        wsPop.top >= 0 &&
        wsPop.bottom <= 900 &&
        wsPop.right <= 1440,
      `「添加工作区」浮层展开且完整落于视口内（${Math.round(wsPop.width)}x${Math.round(wsPop.height)}）`,
      JSON.stringify(wsPop),
    );
    await evalJs(
      cdp,
      `document.getElementById('wb-workspace-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
    );
    const wsPopClosed = await evalJs(cdp, `document.getElementById('workspace-popover').hidden`);
    check(wsPopClosed === true, 'Escape 正确关闭工作区浮层');

    // Ctrl+K 命令面板
    await evalJs(
      cdp,
      `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }))`,
    );
    const paletteOpen = await evalJs(
      cdp,
      `(() => {
        const el = document.getElementById('wb-cmd-palette');
        const card = el.querySelector('.wb-cmd-card') || el;
        const r = card.getBoundingClientRect();
        return {
          hidden: el.hidden,
          items: document.querySelectorAll('#wb-cmd-list .wb-cmd-item').length,
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
        };
      })()`,
    );
    check(
      !paletteOpen.hidden &&
        paletteOpen.items >= 8 &&
        paletteOpen.left >= 0 &&
        paletteOpen.right <= 1440 &&
        paletteOpen.top >= 0 &&
        paletteOpen.bottom <= 900,
      `Ctrl+K 命令面板正常唤起且位于视口内（items=${paletteOpen.items}）`,
      JSON.stringify(paletteOpen),
    );
    const filteredCount = await evalJs(
      cdp,
      `(() => {
        const inp = document.getElementById('wb-cmd-input');
        inp.value = '并行';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        return document.querySelectorAll('#wb-cmd-list .wb-cmd-item').length;
      })()`,
    );
    check(
      filteredCount >= 1 && filteredCount < paletteOpen.items,
      `命令面板关键字过滤生效（匹配 ${filteredCount} 项）`,
    );
    await evalJs(
      cdp,
      `document.getElementById('wb-cmd-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
    );
    const paletteClosed = await evalJs(cdp, `document.getElementById('wb-cmd-palette').hidden`);
    check(paletteClosed === true, 'Escape 正确关闭 Ctrl+K 命令面板');

    console.log('\n== 6. 底部成本指标同行对齐、Commit Graph 迹线与服务面板 ==');
    await evalJs(
      cdp,
      `(() => {
        const inp = document.getElementById('input');
        inp.value = '你好，请简短问候';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('btn-send').click();
      })()`,
    );
    await waitForCondition(
      cdp,
      `document.querySelectorAll('#trajectory .traj-line').length >= 1`,
      10_000,
    );

    const metaAlign = await evalJs(
      cdp,
      `(() => {
        const st = document.getElementById('status').getBoundingClientRect();
        const met = document.getElementById('wb-inline-metrics').getBoundingClientRect();
        return {
          statusTop: st.top,
          metricsTop: met.top,
          metricsWidth: met.width,
          metricsText: document.getElementById('wb-inline-metrics').textContent,
        };
      })()`,
    );
    check(
      metaAlign.metricsWidth > 20 && Math.abs(metaAlign.statusTop - metaAlign.metricsTop) < 12,
      `底部成本指标与「已连接」同处一行（${metaAlign.metricsText}）`,
      JSON.stringify(metaAlign),
    );

    // 切到执行迹线 Tab
    await evalJs(cdp, `document.querySelector('.wb-tab-btn[data-tab="trace"]').click()`);
    const traceGeom = await evalJs(
      cdp,
      `(() => {
        const first = document.querySelector('#trajectory .traj-line');
        if (!first) return null;
        const r = first.getBoundingClientRect();
        const cs = getComputedStyle(first);
        return { height: r.height, width: r.width, paddingLeft: parseFloat(cs.paddingLeft) };
      })()`,
    );
    check(
      traceGeom && traceGeom.height > 14 && traceGeom.width > 120 && traceGeom.paddingLeft >= 20,
      `Commit Graph 迹线节点几何正常（${Math.round(traceGeom?.width || 0)}x${Math.round(traceGeom?.height || 0)}, railPad=${traceGeom?.paddingLeft}px）`,
      JSON.stringify(traceGeom),
    );

    // 切到终端 & 服务 Tab
    await evalJs(cdp, `document.querySelector('.wb-tab-btn[data-tab="ops"]').click()`);
    await waitForCondition(
      cdp,
      `Boolean(document.getElementById('wb-services-list') && document.getElementById('wb-services-list').textContent.includes('after-check'))`,
      6_000,
    );
    const opsReloadBtn = await evalJs(
      cdp,
      `(() => {
        const b = document.getElementById('wb-btn-hooks-reload');
        const r = b ? b.getBoundingClientRect() : null;
        return r && r.width > 20 && r.height > 14;
      })()`,
    );
    check(opsReloadBtn === true, '「终端 & 服务」面板展示声明式钩子与「重载钩子」按钮');

    console.log('\n== 7. 深浅双主题切换亮度与零错误守卫 ==');
    const darkBg = await evalJs(cdp, `getComputedStyle(document.body).backgroundColor`);
    const darkLum = parseRgbLuminance(darkBg);
    await evalJs(cdp, `document.getElementById('btn-theme-toggle').click()`);
    const lightState = await evalJs(
      cdp,
      `({ isLight: document.body.classList.contains('wb-light'), bg: getComputedStyle(document.body).backgroundColor })`,
    );
    const lightLum = parseRgbLuminance(lightState.bg);
    check(
      lightState.isLight && lightLum > darkLum + 100,
      `深浅双主题切换生效且亮度反差明显（dark=${darkBg} [L=${Math.round(darkLum)}] -> light=${lightState.bg} [L=${Math.round(lightLum)}]）`,
    );

    check(
      consoleErrors.length === 0,
      `全程零 console.error（实际 ${consoleErrors.length}）`,
      consoleErrors.join(' | '),
    );
    check(
      pageExceptions.length === 0,
      `全程零未捕获页面异常（实际 ${pageExceptions.length}）`,
      pageExceptions.join(' | '),
    );
  } finally {
    if (cdp) cdp.close();
    killProcessTree(browserChild);
    killProcessTree(serverChild);
    await new Promise((r) => setTimeout(r, 250));
    fs.rmSync(tmpWorkspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    fs.rmSync(tmpProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }

  if (failures > 0) {
    console.error(`\n[smoke:browser] 失败 ${failures} 项`);
    process.exit(1);
  }
  console.log('\n[smoke:browser] ALL PASSED ✅');
}

main().catch((err) => {
  console.error('[smoke:browser] 异常退出:', err);
  process.exit(1);
});
