'use strict';

/**
 * 统一 CLI 与 Headless Harness 端到端冒烟测试（Spec 009，零新增依赖）。
 *
 * 真实拉起构建产物 `node out/cli/codehelm.js`，端到端验证：
 *  1. Shebang 头（`#!/usr/bin/env node`）、`--version` 与 `--help`
 *  2. `codehelm doctor`：合法工作区（`harness.json` + `hooks.json` + Git Worktree）五维通过，
 *     以及高危钩子（`rm -rf /`）被 fail-closed 拦截并返回退出码 1
 *  3. `codehelm run --plan --fake-model --json`：只读计划产出、零文件改动
 *  4. `codehelm run --dev --verify --fake-model --json`：真实补丁落盘、声明式钩子执行与工程校验通过
 *  5. `codehelm web --workspace <tmp> --fake-model`：一键拉起三栏 Web Harness 并通过一次性登录票据握手
 *
 * 运行：node scripts/smokeCli.js（或 npm run smoke:cli）
 */
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CLI_SCRIPT = path.join(ROOT, 'out', 'cli', 'codehelm.js');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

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
 * 异步执行 CLI 子进程并收集 stdout / stderr / exitCode（避免同步 spawnSync 在本机沙箱偶发 EBUSY）。
 *
 * @param {string[]} args
 * @param {{ cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }} [opts]
 * @returns {Promise<{ code: number; stdout: string; stderr: string }>}
 */
function execCli(args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_SCRIPT, ...args], {
      cwd: opts.cwd ?? ROOT,
      env: { ...process.env, ...opts.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      reject(new Error(`CLI 执行超时: codehelm ${args.join(' ')}`));
    }, opts.timeoutMs ?? 20000);

    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * @param {string} urlStr
 * @returns {Promise<{ statusCode: number; headers: http.IncomingHttpHeaders }>}
 */
function httpProbe(urlStr) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname + u.search,
        method: 'GET',
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          resolve({ statusCode: res.statusCode ?? 0, headers: res.headers });
        });
      },
    );
    req.setTimeout(8000, () => req.destroy(new Error('HTTP probe timeout')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * 启动 `codehelm web` 并等待 `CODEHELM_WEB_URL=` 就绪后验证 HTTP 握手与退出。
 *
 * @param {string} workspaceDir
 * @returns {Promise<{ daemonPort: number; bootstrapUrl: string; statusCode: number; cookieHeader: string }>}
 */
function verifyWebSubcommand(workspaceDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [CLI_SCRIPT, 'web', '--workspace', workspaceDir, '--fake-model', '--agent', 'real'],
      {
        cwd: workspaceDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    let outBuf = '';
    let daemonPort = 0;
    let bootstrapUrl = '';
    let settled = false;

    const cleanup = () => {
      return new Promise((done) => {
        if (child.exitCode !== null) {
          done(undefined);
          return;
        }
        const killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
          done(undefined);
        }, 3000);
        child.once('exit', () => {
          clearTimeout(killTimer);
          done(undefined);
        });
        try {
          child.kill('SIGTERM');
        } catch {
          clearTimeout(killTimer);
          done(undefined);
        }
      });
    };

    const startupTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void cleanup().then(() => reject(new Error(`codehelm web 启动超时，已输出：\n${outBuf}`)));
    }, 15000);

    child.stdout.on('data', (chunk) => {
      outBuf += String(chunk);
      const portMatch = outBuf.match(/CODEHELM_DAEMON_PORT=(\d+)/);
      if (portMatch) daemonPort = Number(portMatch[1]);
      const urlMatch = outBuf.match(/CODEHELM_WEB_URL=(http:\/\/127\.0\.0\.1:\d+\/\S+)/);
      if (urlMatch) bootstrapUrl = urlMatch[1];

      if (!settled && daemonPort > 0 && bootstrapUrl) {
        settled = true;
        clearTimeout(startupTimer);
        httpProbe(bootstrapUrl)
          .then(async (res) => {
            const setCookie = Array.isArray(res.headers['set-cookie'])
              ? res.headers['set-cookie'].join('; ')
              : String(res.headers['set-cookie'] ?? '');
            await cleanup();
            resolve({
              daemonPort,
              bootstrapUrl,
              statusCode: res.statusCode,
              cookieHeader: setCookie,
            });
          })
          .catch(async (err) => {
            await cleanup();
            reject(err);
          });
      }
    });

    child.stderr.on('data', (chunk) => {
      outBuf += String(chunk);
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(startupTimer);
      reject(err);
    });
  });
}

async function main() {
  assert(fs.existsSync(CLI_SCRIPT), 'out/cli/codehelm.js 构建产物已存在');
  const firstLine = fs.readFileSync(CLI_SCRIPT, 'utf8').split(/\r?\n/)[0];
  assert(firstLine === '#!/usr/bin/env node', 'CLI 产物首行具备标准 Node shebang', firstLine);

  section('1. 版本号与帮助信息');
  const ver = await execCli(['--version']);
  assert(ver.code === 0, '--version 退出码为 0', ver.code);
  assert(
    ver.stdout.trim() === `codehelm v${PKG_VERSION}`,
    `--version 输出与 package.json (${PKG_VERSION}) 一致`,
    ver.stdout.trim(),
  );

  const help = await execCli(['--help']);
  assert(help.code === 0, '--help 退出码为 0', help.code);
  assert(
    help.stdout.includes('web') && help.stdout.includes('run') && help.stdout.includes('doctor'),
    '--help 列出 web / run / doctor 三大子命令',
  );

  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-smoke-cli-'));
  try {
    // 初始化临时 Git 仓库 + harness.json + hooks.json
    spawnSync('git', ['init'], { cwd: tmpRepo, windowsHide: true });
    spawnSync('git', ['config', 'user.email', 'smoke@codehelm.local'], {
      cwd: tmpRepo,
      windowsHide: true,
    });
    spawnSync('git', ['config', 'user.name', 'CodeHelm Smoke'], {
      cwd: tmpRepo,
      windowsHide: true,
    });
    fs.writeFileSync(path.join(tmpRepo, 'hello.txt'), 'INITIAL\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpRepo, 'package.json'),
      JSON.stringify({ name: 'smoke-proj', version: '1.0.0', scripts: { test: 'node -v' } }),
      'utf8',
    );
    fs.mkdirSync(path.join(tmpRepo, '.codehelm'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRepo, '.codehelm', 'harness.json'),
      JSON.stringify({
        verify: { nodeVersion: 'node --version' },
        protectedPaths: ['secrets/**'],
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpRepo, '.codehelm', 'hooks.json'),
      JSON.stringify({
        hooks: [
          {
            name: 'after-write-check',
            event: 'afterTool',
            toolMatch: 'write_*',
            command: 'node --version',
          },
        ],
      }),
      'utf8',
    );
    spawnSync('git', ['add', '.'], { cwd: tmpRepo, windowsHide: true });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo, windowsHide: true });

    section('2. codehelm doctor 五维体检（健康工作区 & 高危钩子拦截）');
    const docOk = await execCli([
      'doctor',
      '--workspace',
      tmpRepo,
      '--offline',
      '--base-url',
      'http://127.0.0.1:11434/v1',
      '--json',
    ]);
    assert(
      docOk.code === 0,
      '合法工作区 doctor --offline 退出码为 0',
      docOk.stderr || docOk.stdout,
    );
    const docReport = JSON.parse(docOk.stdout);
    assert(docReport.ok === true, 'doctor JSON ok === true');
    assert(
      Array.isArray(docReport.checks) && docReport.checks.length === 5,
      'doctor 覆盖全部 5 项体检维度',
      docReport.checks?.length,
    );
    const byId = Object.fromEntries(docReport.checks.map((c) => [c.id, c.status]));
    assert(byId.worktree === 'pass', 'Git Worktree 体检为 pass', byId.worktree);
    assert(byId.harness === 'pass', 'harness.json 体检为 pass', byId.harness);
    assert(byId.hooks === 'pass', 'hooks.json 体检为 pass', byId.hooks);

    // 写入高危钩子测试 fail-closed 体检拒绝
    const goodHooksRaw = fs.readFileSync(path.join(tmpRepo, '.codehelm', 'hooks.json'), 'utf8');
    fs.writeFileSync(
      path.join(tmpRepo, '.codehelm', 'hooks.json'),
      JSON.stringify({
        hooks: [{ name: 'danger', event: 'onSessionEnd', command: 'rm -rf /' }],
      }),
      'utf8',
    );
    const docBad = await execCli([
      'doctor',
      '--workspace',
      tmpRepo,
      '--offline',
      '--base-url',
      'http://127.0.0.1:11434/v1',
      '--json',
    ]);
    assert(docBad.code === 1, '包含高危钩子的 hooks.json 令 doctor 返回退出码 1', docBad.code);
    const badReport = JSON.parse(docBad.stdout);
    assert(badReport.ok === false, '高危钩子 doctor JSON ok === false');
    const badHooksCheck = badReport.checks.find((c) => c.id === 'hooks');
    assert(badHooksCheck?.status === 'fail', 'hooks 检查项状态为 fail', badHooksCheck?.status);
    // 恢复合法 hooks.json
    fs.writeFileSync(path.join(tmpRepo, '.codehelm', 'hooks.json'), goodHooksRaw, 'utf8');

    section('3. codehelm run --plan（无头只读规划）');
    const planRun = await execCli([
      'run',
      '请先规划如何修改 <file path="hello.txt">',
      '--workspace',
      tmpRepo,
      '--plan',
      '--fake-model',
      '--json',
    ]);
    assert(planRun.code === 0, 'run --plan 退出码为 0', planRun.stderr || planRun.stdout);
    const planJson = JSON.parse(planRun.stdout);
    assert(planJson.ok === true && planJson.mode === 'plan', 'run --plan JSON ok 且 mode=plan');
    assert(planJson.changedFiles === 0, 'run --plan 零文件修改', planJson.changedFiles);
    assert(
      typeof planJson.plan === 'string' && planJson.plan.includes('计划'),
      'run --plan 返回结构化计划正文',
    );
    assert(
      fs.readFileSync(path.join(tmpRepo, 'hello.txt'), 'utf8') === 'INITIAL\n',
      'run --plan 后磁盘文件保持原样',
    );

    section('4. codehelm run --dev --verify（无头开发 + 补丁落盘 + 工程校验）');
    const devRun = await execCli([
      'run',
      '请修改文件 <file path="hello.txt">',
      '--workspace',
      tmpRepo,
      '--dev',
      '--verify',
      '--fake-model',
      '--json',
    ]);
    assert(devRun.code === 0, 'run --dev --verify 退出码为 0', devRun.stderr || devRun.stdout);
    const devJson = JSON.parse(devRun.stdout);
    assert(devJson.ok === true && devJson.mode === 'dev', 'run --dev JSON ok 且 mode=dev');
    assert(devJson.changedFiles === 1, 'run --dev 记录 1 个改动文件快照', devJson.changedFiles);
    assert(
      fs.readFileSync(path.join(tmpRepo, 'hello.txt'), 'utf8') === 'REAL-DAEMON-WRITE',
      'run --dev 已将补丁真实写入 hello.txt',
    );
    assert(
      devJson.verify && devJson.verify.ok === true && devJson.verify.results.length === 1,
      'run --verify 自动执行 harness.json 工程校验并通过',
    );

    section('5. codehelm web（一键启动本地三栏 Web Harness）');
    const webRes = await verifyWebSubcommand(tmpRepo);
    assert(webRes.daemonPort > 0, 'codehelm web 成功拉起内置 Daemon 端口', webRes.daemonPort);
    assert(
      webRes.statusCode === 302 && webRes.cookieHeader.includes('HttpOnly'),
      'codehelm web 一次性登录链接返回 302 并签发 HttpOnly 会话 Cookie',
      webRes.statusCode,
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  if (failures > 0) {
    console.error(`\n[smoke:cli] FAILED (${failures} assertions failed)`);
    process.exit(1);
  }
  console.log('\n[smoke:cli] ALL PASSED ✅');
}

main().catch((err) => {
  console.error('[smoke:cli] fatal:', err);
  process.exit(1);
});
