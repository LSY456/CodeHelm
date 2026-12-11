'use strict';

/**
 * esbuild 构建脚本：
 *  - 扩展宿主：src/extension.ts            -> out/extension.js      (node, external: vscode/ws)
 *  - 参考 daemon：src/daemon/index.ts      -> out/daemon/index.js   (node, external: ws)
 *  - webview 静态资源：media/               -> out/media/
 *
 * 用法：node esbuild.js [--watch]
 */
const esbuild = require('esbuild');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const watch = process.argv.includes('--watch');

// 版本号单点化：`shared/version.ts` 不再手写 semver，改由这里把 package.json 的版本注入进去。
// 起因是一次真实漂移 —— 该文件停在 0.3.0 而 package.json 已经是 0.8.0，daemonVersion 显示在
// 状态行上（「已连接 daemon v0.3.0」），差了 5 个小版本却没人发现。手写值必然腐坏，故删掉手写路径。
const pkgVersion = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'),
).version;

// 标注成 BuildOptions 是为了让 platform / target 保持字面量类型 —— 不标的话它们被推断成
// 普通 string，展开进 esbuild.context() 时就不满足 BuildOptions 的联合类型要求。
/** @type {import('esbuild').BuildOptions} */
const common = {
  bundle: true,
  sourcemap: true,
  platform: 'node',
  target: 'node18',
  external: ['vscode', 'ws'],
  logLevel: 'info',
  legalComments: 'none',
  // 体积治理（2026-11-23）：包里最大的是三份 bundle，而 VSIX 只剩 2.5 KB 余量。
  //  - minify：只改产物形态，不改行为；包本身不带 sourcemap（`.vscodeignore` 里 `**/*.map`），
  //    所以"保留可读产物便于调试"在这里换不到任何东西 —— 装到用户机器上的那几份从来就没人读。
  //  - charset utf8：esbuild 默认把非 ASCII 转义成 \uXXXX（每字 6 字节），而本项目的
  //    中文文案在 daemon bundle 里就有 5000 多处，白白多出一截。
  minify: true,
  charset: 'utf8',
  define: { __CODEHELM_PKG_VERSION__: JSON.stringify(String(pkgVersion)) },
};

async function copyMedia() {
  const srcDir = path.join(__dirname, 'media');
  const outDir = path.join(__dirname, 'out', 'media');
  // 跳过三类：webview.js 由 esbuild 打包产出；*.css 与 *.html 在下方分别做压缩处理。
  fs.cpSync(srcDir, outDir, {
    recursive: true,
    force: true,
    filter: (src) => !src.endsWith('webview.js') && !src.endsWith('.css') && !src.endsWith('.html'),
  });
  // 样式在运行期被**内联进 HTML**（`webviewPanel#getHtml` 读 out/media/webview.css），
  // 所以压缩收益直接算进面板体积，与外部样式表能不能缓存无关。
  // 源文件 `media/webview.css` 保持可读：`src/webview/panel.test.js` 读的就是那一份。
  for (const name of fs.readdirSync(srcDir)) {
    if (name.endsWith('.css')) {
      const css = fs.readFileSync(path.join(srcDir, name), 'utf8');
      const minified = await esbuild.transform(css, {
        loader: 'css',
        minify: true,
        charset: 'utf8',
      });
      fs.writeFileSync(path.join(outDir, name), minified.code);
    } else if (name.endsWith('.html')) {
      // 安全压缩 HTML：剥离源码注释与标签间多余缩进/空行，保留 __NONCE__/__CSS__/__CSP_SOURCE__/__JS_URI__ 与属性空格
      const html = fs.readFileSync(path.join(srcDir, name), 'utf8');
      const compacted = html
        .replace(/<!--[\s\S]*?-->/g, '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .join('\n')
        .replace(/>\n</g, '><');
      fs.writeFileSync(path.join(outDir, name), compacted, 'utf8');
    }
  }
  console.log('[esbuild] media -> out/media (webview.js excluded, css & html minified)');
}

async function copyWebWorkbench() {
  const srcDir = path.join(__dirname, 'web');
  if (!fs.existsSync(srcDir)) return;
  const outDir = path.join(__dirname, 'out', 'web');
  fs.mkdirSync(outDir, { recursive: true });
  for (const name of fs.readdirSync(srcDir)) {
    if (name.endsWith('.css')) {
      const css = fs.readFileSync(path.join(srcDir, name), 'utf8');
      const minified = await esbuild.transform(css, {
        loader: 'css',
        minify: true,
        charset: 'utf8',
      });
      fs.writeFileSync(path.join(outDir, name), minified.code);
    } else if (name.endsWith('.html')) {
      const html = fs.readFileSync(path.join(srcDir, name), 'utf8');
      const compacted = html
        .replace(/<!--[\s\S]*?-->/g, '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .join('\n')
        .replace(/>\n</g, '><');
      fs.writeFileSync(path.join(outDir, name), compacted, 'utf8');
    }
  }
  console.log('[esbuild] web -> out/web (independent workbench, excluded from VSIX)');
}

function ensureCliExecutable() {
  const cliOut = path.join(__dirname, 'out', 'cli', 'codehelm.js');
  if (!fs.existsSync(cliOut)) return;
  const SHEBANG = '#!/usr/bin/env node';
  const raw = fs.readFileSync(cliOut, 'utf8');
  if (!raw.startsWith(SHEBANG)) {
    const stripped = raw.replace(/^#![^\r\n]*\r?\n/, '');
    fs.writeFileSync(cliOut, `${SHEBANG}\n${stripped}`, 'utf8');
  } else if (raw.startsWith(`${SHEBANG}\r\n`)) {
    fs.writeFileSync(cliOut, `${SHEBANG}\n${raw.slice(SHEBANG.length + 2)}`, 'utf8');
  }
  try {
    fs.chmodSync(cliOut, 0o755);
  } catch {
    /* ignore on platforms without POSIX chmod */
  }
}

async function main() {
  // 构建指纹：每次构建生成随机 buildId 落盘 out/buildId.json。
  // daemon 握手时上报，扩展比对发现不一致即复用到了旧构建 daemon，自动回收重启。
  const buildId = crypto.randomBytes(8).toString('hex');
  fs.mkdirSync(path.join(__dirname, 'out'), { recursive: true });
  fs.writeFileSync(
    path.join(__dirname, 'out', 'buildId.json'),
    JSON.stringify({ id: buildId, ts: Date.now() }, null, 2),
  );
  console.log(`[esbuild] buildId=${buildId}, version=${pkgVersion}`);

  // 扩展宿主 / daemon（node 平台）
  const nodeCtx = await esbuild.context({
    ...common,
    entryPoints: {
      extension: 'src/extension.ts',
      'daemon/index': 'src/daemon/index.ts',
      // 独立本地 Web 工作台入口（随 out/web/ 自动排除出 VSIX，不占用扩展包体积预算）
      'web/server': 'src/daemon/webMain.ts',
      // 独立统一 CLI 入口（随 out/cli/ 自动排除出 VSIX，不占用扩展包体积预算）
      'cli/codehelm': 'src/cli/index.ts',
      // 独立产出 model 适配层与 toolcall 解析，供 scripts/smokeReal.js 真实连通验证复用（不经 daemon 入口）
      'daemon/model': 'src/daemon/model.ts',
      'daemon/toolcall': 'src/daemon/toolcall.ts',
    },
    plugins: [
      {
        name: 'cli-shebang',
        setup(build) {
          build.onEnd(() => {
            ensureCliExecutable();
          });
        },
      },
    ],
    outdir: 'out',
  });

  // 集成测试（@vscode/test-electron）：独立编译到 out/test/integration/*.js，
  // 由 Extension Development Host 加载；mocha 运行时 require（external），vscode/ws 亦然。
  const testDir = path.join(__dirname, 'src', 'test', 'integration');
  // 显式标注：`{}` 的空对象字面量会被推断成 `{}` 类型，装不下后面按文件名填进去的键值。
  /** @type {Record<string, string>} */
  const testEntries = {};
  if (fs.existsSync(testDir)) {
    for (const f of fs.readdirSync(testDir)) {
      if (f.endsWith('.ts')) {
        testEntries[`test/integration/${f.replace(/\.ts$/, '')}`] = path.join(testDir, f);
      }
    }
  }
  const testCtx = await esbuild.context({
    bundle: true,
    sourcemap: true,
    platform: 'node',
    target: 'node18',
    format: 'cjs',
    external: ['vscode', 'ws', 'mocha'],
    logLevel: 'info',
    legalComments: 'none',
    entryPoints: testEntries,
    outdir: 'out',
  });

  // Webview（browser 平台：marked + highlight.js + dompurify 全部内联，外链为零，符合 CSP）
  const webCtx = await esbuild.context({
    bundle: true,
    sourcemap: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2020',
    logLevel: 'info',
    legalComments: 'none',
    // 同 `common`：这是包里最大的一份产物（原始 374 KB）
    minify: true,
    charset: 'utf8',
    entryPoints: { webview: 'media/webview.js' },
    outdir: 'out/media',
  });

  // 独立本地 Web 三栏工作台（排除出 VSIX，不占用扩展包体积预算）
  const hasWorkbench = fs.existsSync(path.join(__dirname, 'web', 'workbench.js'));
  const workbenchCtx = hasWorkbench
    ? await esbuild.context({
        bundle: true,
        sourcemap: true,
        platform: 'browser',
        format: 'iife',
        target: 'es2020',
        logLevel: 'info',
        legalComments: 'none',
        minify: true,
        charset: 'utf8',
        entryPoints: { workbench: 'web/workbench.js' },
        outdir: 'out/web',
      })
    : null;

  if (watch) {
    await nodeCtx.watch();
    await testCtx.watch();
    await webCtx.watch();
    if (workbenchCtx) await workbenchCtx.watch();
    await copyMedia();
    await copyWebWorkbench();
    console.log('[esbuild] watching...');
    // watch 模式下保持进程存活
    setInterval(() => {}, 1 << 30);
  } else {
    const tasks = [nodeCtx.rebuild(), testCtx.rebuild(), webCtx.rebuild()];
    if (workbenchCtx) tasks.push(workbenchCtx.rebuild());
    await Promise.all(tasks);
    await nodeCtx.dispose();
    await testCtx.dispose();
    await webCtx.dispose();
    if (workbenchCtx) await workbenchCtx.dispose();
    await copyMedia();
    await copyWebWorkbench();
    ensureCliExecutable();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
