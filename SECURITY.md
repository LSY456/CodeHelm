# 安全策略（Security Policy）

## 支持的版本

| 版本 | 支持状态 |
| --- | --- |
| `1.4.x` | ✅ 活跃支持 |
| `1.3.x` | ⚠️ 仅限安全修复 |

## 安全模型与信任边界

`codehelm` 由两部分组成：VSCode 扩展（上下文捕获器 / 交互面板）与本地 Agent Daemon。
安全边界建立在以下前提下：**本地机器已受信任，攻击面是"同一台机器上的其他进程 / 恶意 web 页面"**。

已实施的控制：

1. **网络边界**：daemon 仅绑定 `127.0.0.1` 随机端口，不暴露公网；端口经 stdout/端口文件上报。
2. **握手鉴权**：WebSocket 打开必须携带 `Authorization: Bearer <token>`（一次一进程的随机 24 字节 token，
   经环境变量传递、不写盘）；任何带浏览器 `Origin` 的连接一律拒绝（防 CSWSH）。
   **token 为空或非字符串直接拒绝**（fail-closed）：判定函数不会为"空 token"拼出 `Bearer `
   这条可预测的期望值，启动侧另有 `index.ts` 的 `if (!args.token) exit(1)` 一道。
3. **路径护栏（canonical）**：所有文件读写以 `fs.realpathSync` 解析后的**规范路径**做包含判断，
   拒绝符号链接 / 目录联结（Windows junction）逃逸、`..` 逃逸、NUL 字符、Windows 备用数据流（ADS）
   与 Windows **保留设备名**（`CON`/`PRN`/`AUX`/`NUL`/`COM1-9`/`LPT1-9`/`CONIN$`/`CONOUT$`）。
   设备名这一条只拦**裸名**：实测 Node 能创建同名字面文件（libuv 走 `\\?\`，设备名解析被绕过），
   而 `cmd /c del CON` 与 PowerShell `Remove-Item -LiteralPath CON` 都删不掉 —— 放行等于允许在工作区里
   制造用户清理不掉的幽灵文件。带扩展名的 `con.txt`/`nul.log` 实测是普通文件（建、读、删都正常），
   不拦。**残余**：`bash_execute` 里的 `type CON` 会阻塞到命令超时 —— 那是命令层（有超时兜底），
   路径护栏管不到命令串。
4. **能力分级**：握手声明 `allowedTools / allowedDirs / maxConcurrency`，越权工具直接禁用、越界路径拒绝（`-32012`）。
5. **命令执行防护**：`bash_execute` 经内置高危拒绝规则（默认拒绝 + 用户策略并集）+ 人工审批，
   执行时受 cwd 约束、环境变量最小化（剥离 token/密钥）、超时整棵进程树终止；
   Linux 检测到 bubblewrap 时改用命名空间隔离（只读根 + 工作区外不可写 + 网络隔离）。
6. **改动人审**：文件修改一律先经 Diff 审查（`file.patch.pending` → 用户 accept 后落盘），Agent 不直接写盘。
7. **密钥脱敏 + 目录私有化**：轨迹持久化前对密钥 / Token / 密码 / 私钥词面统一脱敏。格式固定的凭据按前缀与长度
   精确识别（OpenAI `sk-`、Anthropic `sk-ant-`、Stripe `sk_live_`/`sk_test_`、GitHub `ghp_`/`github_pat_`、
   GitLab `glpat-`、Google `AIza…`、AWS `AKIA…`、Slack `xox?-`、`Bearer`），PEM 私钥按**整块**处理
   （含输出被截断、只剩 BEGIN 与正文的半截块）。没有固定前缀的「键=值」形态（`password` / `passwd` /
   `secret` / `token` / `api_key`）按值的三种形状识别：成对引号（含空格，`password="a b c"`）、
   单引号、裸值（到空白为止）；引号未闭合（输出被截断）时吃到行尾、不跨行；键名本身可带引号，
   以覆盖 JSON 形态（`{"password": "…"}`）。
   **不覆盖**的是没有固定形状的自建服务随机串 —— 认不出来的宁可漏，也不对普通哈希/构建 ID 打码。
   `.codehelm/` 的可读范围**按平台收紧**：POSIX 用目录 `0700` / 文件 `0600`；Windows 上 `mode` 只切只读位、
   拦不住 NTFS 的 DACL（实测以 `mode: 0o600` 建出的文件 ACL 仍是父目录继承的那几条），因此改为直接
   改 ACL —— 去掉继承，只留「当前用户 + `SYSTEM` + `Administrators`」，并用 `(OI)(CI)` 让子目录与文件
   自动继承（`shared/codehelmDir.ts#hardenCodeHelmDirAcl`）。保留后两者不算放水：它们在 Windows 上等价于
   POSIX 的 root，而 root 本来就绕得过 `0600`。
8. **Webview 隔离**：CSP `default-src 'none'` + nonce 脚本；Webview 无网络权限，仅经扩展中转。
9. **长期记忆写入必过审批**：模型只能通过 `remember` 工具*提议*一条内容，落地前一律走人工审批
   （`approval.request { tool: 'remember' }`，Webview 渲染为「建议记住」卡片）；拒绝则明确回灌"没有记住"。
   daemon 不做后台自动抽取，不存在"用户不知情就被写进记忆"的通路。
   - 存储 `.codehelm/memory.json`，原子写（临时文件 + `rename`）且 `0600`；落盘前内容强制单行化
     （`\s+` → 空格），避免多行文本在系统提示词里伪造出新的指令条目。
   - 三处硬上限：条目 40 / 单条 200 字 / 进提示词 2000 字符；超限**显式拒绝**或明说"另有 N 条未展开"，
     不静默截断、不淘汰旧条目。
   - 记忆只会被拼进**系统提示词末尾**（`messages[0]`），且附带"与本轮明确指令冲突时以本轮为准"，
     因此它无法改写工具白名单、路径护栏或审批策略——记忆影响的是措辞偏好，不是权限。
   - 读盘失败（JSON 损坏）保留内存中已有条目并记日志，一次读坏不会静默清空用户批准过的偏好。
10. **免审批白名单（信任记忆）只有两种粒度**：点「批准并记住」时不存命令全文，而是存「程序 + 首个参数」
   的 prefix 模板（`npm run build` → `npm run`）；**高危程序**（`rm`/`del`/`format`/`kill`/`chmod`…）、
   **34 个解释器与命令包装器**（`INTERPRETER_PROGRAMS`，含 `sh`/`bash`/`cmd`/`powershell`/`pwsh`/`node`/
   `python`/`env`/`xargs`/`sudo` 等）以及**任何复合命令**（`&&`、`;`、`|`、`$()`、重定向、换行）只存整条
   exact —— 连接符或解释器内联代码可在前缀后执行任意逻辑，放行一次等于绕过后续审批。
   判定前程序名先**规范化**：取路径最后一段、剥掉尾部点与空格、剥掉 `.exe/.com/.cmd/.bat`、统一
   小写、引号开头的按成对引号取 —— 这样 `/bin/rm`、`rm.exe`、`DEL.CMD`、`PY.EXE` 与原名同等对待，
   不会因为写法变形而漏掉分级。规范化只会让判定更严，规则模板仍用原始 token，旧 `trust.json` 无需迁移。
11. **独立本地 Web 网关安全护栏（`src/daemon/webGateway.ts`）**：
    - 仅绑定 `127.0.0.1` 随机端口；全部 HTTP 与 WebSocket 请求强制校验回环 `Host` 白名单，防御 DNS Rebinding。
    - 首次访问需凭一次性 24 字节随机 `ticket`（常量时间比对，使用后立即失效，重放返 401）换取 `HttpOnly; SameSite=Strict` 会话 Cookie。
    - WebSocket 升级执行 `Host` + 回环 `Origin` + 会话 `Cookie` 三重门禁；静态页面下发严格 CSP（`default-src 'none'`、nonce 脚本/样式、`connect-src` 锁定本端口、`frame-ancestors 'none'`、`Referrer-Policy: no-referrer`）。
    - 独立用户配置 `~/.codehelm/config.json` 按平台收紧可读范围（POSIX `0600` / Windows DACL）。
12. **只读调研子代理隔离（`spawn_subagent`）**：硬性 depth=1，工具清单仅暴露 `read_file`/`list_dir`/`grep`/`glob`/`repo_map`，不含写盘、命令执行或递归子代理工具；白名单外调用一律 fail-closed 拒绝，并支持 `AbortSignal` 随时中止。
13. **工作台一键校验双重门控与受保护路径标注**：`web.verify.run` 执行前逐条强制同时通过 `evaluateCommandPolicy`（内置高危拒绝）与 `isDevModeAutoApprovable`（严格非复合只读/验证命令白名单），不满足则拒绝直跑并提示回对话审批；`.codehelm/harness.json` 与 `contextFiles` 读盘均受 canonical 路径护栏与单文件 64 KB 上限约束，`protectedPaths` 命中文件在补丁审查卡显式标注 `[受保护路径]`。
14. **声明式插件钩子安全护栏（`.codehelm/hooks.json`）**：加载与每次触发前均执行 fail-closed 双重校验（`evaluateCommandPolicy` + `isDevModeAutoApprovable`），拒绝复合 shell、写盘与高危命令并记录告警；命令经沙箱执行且严格剥离 API Key/Token 环境变量，超时钳制 `500–15000ms`，单条钩子失败经 `ServiceRegistry` 隔离为告警不中断主循环。
15. **无头 CLI 安全门控与密钥擦除（`src/cli/`）**：`codehelm run` 绝不阻塞等待交互输入；默认审慎模式 fail-closed 拒绝一切文件写入与未信任命令，`--plan` 硬限制只读工具集，`--dev` 仅放行安全只读/验证命令与非 `protectedPaths` 工作区补丁（命中受保护路径一律拒绝），`--verify` 复用双重命令门控与 `CommandSandbox`；`codehelm doctor` 全程剥离 URL 凭据并擦除 `apiKey` 明文。

## 已知残余风险（诚实披露）

- **命令执行仍非全平台 OS 级沙箱**：除 Linux + bubblewrap 外，`bash_execute` 是"策略门控 + 人工审批 +
  应用层加固（cwd 约束 / 环境最小化 / 进程树终止）"，并非容器 / 虚拟机隔离；审批通过后命令以当前用户
  权限执行。即便 Linux 启用 bubblewrap，工作区目录仍可写，请勿在不可信输入上配置过宽的命令白名单。
- **apiKey 传输与存储（已缓解）**：apiKey 经 VSCode **SecretStorage**（OS 级加密存储）保存，不再明文落盘
  settings.json（旧明文配置首次读取自动回迁并清除）；握手仍在 127.0.0.1 回环内明文传输。任何能监听回环
  的进程可截获它——这等于"本机进程已被信任"。
- **同机同用户进程**：token 经环境变量传给 daemon 子进程，本机同用户进程理论上可读取该环境变量。
  若需防御同机恶意用户，请升级为 TLS + 进程内鉴权（见 P4 路线）。
- **长期记忆是"持续生效的输入"**：批准过的条目会进入此后每个会话的系统提示词。它不改变权限，
  但确实会长期影响模型的行为倾向。设置面板可逐条删除或一键清空；`.codehelm/memory.json` 为明文
  （`0600`，仅本用户可读；Windows 上由 `.codehelm/` 的 DACL 保证），请勿把密钥、Token、口令当作"偏好"
  记进去——脱敏只作用于轨迹，不作用于记忆。

- **Windows 上 `.codehelm/` 的隔离依赖 DACL 收紧成功**：`icacls` 被组策略禁用、或工作区落在 FAT/exFAT /
  不支持 ACL 的网络盘时无法收紧，此时 `.codehelm/` 下文件的可读范围等同父目录的默认继承（同机其他标准
  用户可能可读）。轨迹内容已先经脱敏，但这不等于没有残余风险 —— 收紧失败只记一次警告，不阻断使用。

- **常见解释器与包装器白名单强制整条 `exact`（已缓解）**：`sh`/`bash`/`cmd`/`powershell`/`pwsh`/`node`/
  `python`/`env`/`xargs`/`sudo` 等常见解释器与包装器已纳入 `EXACT_ONLY_PROGRAMS`（同受路径/扩展名/大小写/
  引号规范化约束），`buildRuleForCommand` 对 `/bin/sh -c`、`cmd.exe /c`、`"node" -e`、`PY.EXE -c` 等
  一律强制降级为整条 `exact` 规则，不再生成 `sh -c`、`node -e` 这类宽松 prefix 模板。残余风险仅限于
  未列入清单的小众自建包装器脚本，或升级前 `trust.json` 中已保留的历史 `prefix` 规则。
- **内置高危拒绝规则是「对命令文本跑正则」，不是 shell 解析器**：比对前会把每个片段的程序名规范化
  （取路径末段、剥 `.exe/.com/.cmd/.bat`、去成对引号、跳过 `sudo` / `env FOO=1` 这类不改被审对象的启动器），
  因此 `rm.exe -rf /`、`DEL.CMD /s`、`format.com C:`、`rm "-rf" /` 与 `rm -rf /` 同等命中
  `DEFAULT_DENY_PATTERNS`，风险分级也按同一规范化判 `high`。仍未覆盖的是「展开后才出现程序名」的写法
  （`R=rm; $R -rf /`、`$(echo rm) -rf /`）：策略层看不到展开结果，这类命令依然要人工审批，硬拒绝不会替你拦下。

- **单次读取有硬上限（16MB），超限时只返回前缀**：`file.read` / `read_text` 与补丁链路的旧内容比较
  都改成"只读前 N 字节"（不再整份进内存），因此超过上限的文件只能看到开头一段；范围读取
  （`startLine` / `endLine`）此时返回的"总行数"也只反映前缀，不是文件的真实行数。要读超大文件的
  尾部，请先用 `grep` 定位，或改用命令行工具（`tail` / `sed`）。

## 报告漏洞

请通过 **GitHub Security Advisory**（仓库 Settings → Security → 报告漏洞）私下报告，避免公开披露。
报告请包含：受影响版本、复现步骤、影响面与（可选的）修复建议。

我们会在确认后尽快响应，并在修复版本发布后公开致谢（如您同意）。

## 安全开发约定

- 任何涉及路径 / 命令 / 密钥处理的改动，必须随附对应的 vitest 用例。
- 新增具备文件或进程能力的工具前，先评估其在"本机受信任"边界内的越权面。
- 依赖面保持最小（运行时仅 `ws`），新增运行时依赖前需评审其供应链风险。