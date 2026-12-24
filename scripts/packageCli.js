'use strict';

/**
 * 独立打包 CodeHelm CLI + 本地 Web Harness 的轻量 npm 分发包（`dist/codehelm-cli-<version>.tgz`）。
 *
 * 为什么单独组装 staging 目录再 `npm pack`：
 *  - 根 `package.json` 同时承担 VS Code 扩展清单（含 `contributes`、`engines.vscode`、`activationEvents`），
 *    直接对仓库根跑 `npm pack` 会夹带源码/测试/扩展特有字段；
 *  - 通过独立 staging 目录只纳入运行期必需产物（`out/cli/codehelm.js` + `out/web/**`，排除全部 `*.map`），
 *    既不干扰 `vsce package` 的 VSIX 体积守卫，也让非 VS Code 用户可通过 `npx codehelm-cli` / `npm i -g`
 *    直接获得 `codehelm web / run / doctor` 完整体验。
 *
 * 用法：`node scripts/packageCli.js [--skip-build]`（`npm run package:cli`）。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CLI_ENTRY = path.join(ROOT, 'out', 'cli', 'codehelm.js');
const WEB_OUT_DIR = path.join(ROOT, 'out', 'web');
const DIST_DIR = path.join(ROOT, 'dist');

const REQUIRED_ENTRIES = [
  'package.json',
  'out/cli/codehelm.js',
  'out/web/index.html',
  'out/web/workbench.js',
  'LICENSE',
  'README.md',
  'SECURITY.md',
];

/**
 * 异步执行子进程并收集输出（兼容 Windows 沙箱，避免 spawnSync EBUSY）。
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {string} cwd
 * @returns {Promise<{ code: number; stdout: string; stderr: string }>}
 */
function runAsync(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/**
 * @param {string[]} args
 * @param {string} cwd
 */
function runNpm(args, cwd) {
  if (process.platform === 'win32') {
    return runAsync('cmd.exe', ['/d', '/s', '/c', 'npm', ...args], cwd);
  }
  return runAsync('npm', args, cwd);
}

async function main() {
  const skipBuild = process.argv.includes('--skip-build');
  if (!skipBuild || !fs.existsSync(CLI_ENTRY) || !fs.existsSync(WEB_OUT_DIR)) {
    const build = await runAsync(process.execPath, [path.join(ROOT, 'esbuild.js')], ROOT);
    if (build.code !== 0) {
      console.error('[package:cli] 构建失败：\n' + (build.stderr || build.stdout).trim());
      process.exit(build.code);
    }
  }

  if (!fs.existsSync(CLI_ENTRY)) {
    console.error('[package:cli] 缺少构建产物：out/cli/codehelm.js');
    process.exit(1);
  }
  const firstLine = fs.readFileSync(CLI_ENTRY, 'utf8').split(/\r?\n/)[0];
  if (firstLine !== '#!/usr/bin/env node') {
    console.error(`[package:cli] out/cli/codehelm.js 缺少标准 shebang，实际首行：${firstLine}`);
    process.exit(1);
  }

  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const cliPkg = {
    name: 'codehelm-cli',
    version: rootPkg.version,
    description:
      'CodeHelm unified CLI & standalone local Web Harness (web / run / doctor) — lightweight, secure, multi-model AI coding harness.',
    license: rootPkg.license || 'MIT',
    repository: rootPkg.repository,
    homepage: rootPkg.homepage,
    bugs: rootPkg.bugs,
    keywords: [
      'codehelm',
      'ai-coding-agent',
      'cli',
      'harness',
      'deepseek',
      'ollama',
      'claude',
      'local-ai',
    ],
    engines: {
      node: '>=18.0.0',
    },
    bin: {
      codehelm: 'out/cli/codehelm.js',
    },
    files: ['out/cli/codehelm.js', 'out/web/**', 'LICENSE', 'README.md', 'SECURITY.md'],
    dependencies: {
      ws: rootPkg.dependencies?.ws ?? '^8.23.1',
    },
  };

  fs.mkdirSync(DIST_DIR, { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-cli-pkg-'));

  try {
    fs.mkdirSync(path.join(stageDir, 'out', 'cli'), { recursive: true });
    fs.copyFileSync(CLI_ENTRY, path.join(stageDir, 'out', 'cli', 'codehelm.js'));
    try {
      fs.chmodSync(path.join(stageDir, 'out', 'cli', 'codehelm.js'), 0o755);
    } catch {
      /* Windows 无 POSIX chmod 位，忽略 */
    }

    fs.cpSync(WEB_OUT_DIR, path.join(stageDir, 'out', 'web'), {
      recursive: true,
      force: true,
      filter: (src) => !src.endsWith('.map'),
    });

    for (const doc of ['LICENSE', 'README.md', 'SECURITY.md']) {
      fs.copyFileSync(path.join(ROOT, doc), path.join(stageDir, doc));
    }

    fs.writeFileSync(
      path.join(stageDir, 'package.json'),
      JSON.stringify(cliPkg, null, 2) + '\n',
      'utf8',
    );

    const pack = await runNpm(['pack', '--json', '--pack-destination', DIST_DIR], stageDir);
    if (pack.code !== 0) {
      console.error('[package:cli] npm pack 失败：\n' + (pack.stderr || pack.stdout).trim());
      process.exit(pack.code);
    }

    /** @type {Array<{ filename?: string; size?: number; files?: Array<{ path: string }> }>} */
    const metaList = JSON.parse(pack.stdout.trim());
    const meta = Array.isArray(metaList) ? metaList[0] : null;
    if (!meta || !meta.filename) {
      console.error('[package:cli] 无法解析 npm pack 输出：' + pack.stdout);
      process.exit(1);
    }

    const packedFiles = (meta.files ?? []).map((f) => f.path);
    const failures = [];
    for (const req of REQUIRED_ENTRIES) {
      if (!packedFiles.includes(req)) failures.push(`缺少必需文件：${req}`);
    }
    for (const f of packedFiles) {
      if (f.endsWith('.map')) failures.push(`禁入 sourcemap：${f}`);
      if (f.startsWith('src/') || f.startsWith('dist/')) failures.push(`禁入目录：${f}`);
    }

    const tgzPath = path.join(DIST_DIR, meta.filename);
    const bytes = fs.existsSync(tgzPath) ? fs.statSync(tgzPath).size : (meta.size ?? 0);

    if (failures.length > 0) {
      console.error('[package:cli] 清单校验失败：');
      for (const f of failures) console.error('  - ' + f);
      process.exit(1);
    }

    console.log(
      `[package:cli] 已生成 ${path.relative(ROOT, tgzPath)}（${(bytes / 1024).toFixed(1)} KB，${packedFiles.length} 个文件）✅`,
    );
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

main().catch((err) => {
  console.error('[package:cli] 异常：', err);
  process.exit(1);
});
