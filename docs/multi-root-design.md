# 真·多根工作区：设计稿

- 状态：**已实施**（S1/S2/S3 于 2026-11-23 收尾，见 `docs/project-review.md` P1-16）
- 日期：2026-11-17
- 适用基线：`main` @ `3c7feb5`。下文行号均针对该提交，改动后失效，请按符号名重定位。

## 0. 结论

**把「根」从 1 个变成 N 个，但状态仍只留 1 份 —— 根列表只用于沙箱边界，`.dsh/` 锚定主根（第一个文件夹）。**

| 维度 | 决定 | 一句话理由 |
| --- | --- | --- |
| 读写可达范围 | **全部 N 个根** | 这是本需求的全部意义 |
| `.dsh/`（history / trajectory / logs / trust / memory / snapshots / daemon.json） | **只在主根一份** | 会话可跨根，记录按根拆就拼不回来 |
| 相对路径锚点 | **主根** | 相对路径没有锚，必须定一个且可预测 |
| 命令初始 cwd | **主根**（本阶段不开放 per-root cwd） | 不为它设计新 schema；见 §7 |
| 信任白名单 | **一份、窗口级** | 规则本身不含路径维度；与 VSCode Workspace Trust 同粒度 |
| 回滚分组 | **沿用「一次会话一组」**，不新增按根维度 | 快照 index 存绝对路径，加根只会多一层分组 |
| 协议 | `initialize.workspaceRoot` 保留（= 主根），新增可选 `workspaceRoots` | 只加可选字段，不删不改旧字段 |

## 1. 现状（可核验）

统计口径：`grep -rn "workspaceRoot" --include=*.ts src shared` —— **非测试源码 83 行 / 含测试 111 行**。

`assertPathInside` 的调用点 **7 个**（旧待办写「8 个」，此处订正）：

| 位置 | 通路 | 多根后 |
| --- | --- | --- |
| `daemon/tools.ts:27`（`resolveTarget`） | 读 + 写 | 需改 |
| `daemon/tools.ts:31`（`allowedDirs` 收窄） | 读 + 写 | 不改（allowedDirs 语义不变） |
| `daemon/serverGuards.ts:167`（工作区边界） | 读（`file.read` 等） | 需改 |
| `daemon/serverGuards.ts:174`（`allowedDirs` 收窄） | 读 | 不改 |
| `daemon/agent.ts:453`（`safeResolve`） | 读 + 写（旧 mock 通路） | 需改 |
| `daemon/sandbox.ts:66`（`confineCwd`） | 命令 cwd | 需改 |
| `daemon/sessionSnapshot.ts:271`（还原前复核） | **写** | 需改 |

即「写入通路上 3 处」= `tools.ts:27`、`sessionSnapshot.ts:271`、`agent.ts:453`。

另外三处**不是** `assertPathInside` 调用点，但同样被钉在主根：

- `server.ts:219-232` 把 `trajectory` / `trust.json` / `memory.json` / `snapshots` / `detectSandbox` 全部按 `opts.workspaceRoot` 取路径；
- `daemon/index.ts:88-92` 的 `ensureDshDir` 与日志路径、`daemonManager.ts:503/545/597` 的端口文件；
- `sandbox.ts:134-136` bwrap 的 `--bind <workspaceRoot>` —— **多根时 B 根在 Linux + bwrap 下会落到只读挂载里**（`--ro-bind / /`），这是必须一起改的点，漏了就是「Linux 能读不能写」的诡异 bug。

顺带发现一处既有缺陷，本次一并修：`server.ts:381` 的 `initialize` 对 `workspaceRoot` **只校验非空、不校验与 daemon 启动参数一致** —— 客户端传什么都被静默忽略，daemon 一直用 argv 的值。

## 2. 三个设计决策

### D1 `.dsh/` 只在主根一份

**理由**

1. `.dsh/` 里没有任何一项天然按根分：`daemon.json` 是**一个进程**的端口、`logs` 是一个进程的输出、`snapshots` 是**一次会话**的回滚集、`history.json` 是会话列表。按根拆等于要求「同一会话在 A 根产生的快照」和「在 B 根产生的快照」能被一次回滚同时取到 —— 那又得在还原时跨目录合并，等于先拆后拼。
2. 拆开就必然出现「一个会话两份记录」，而 UI 的会话列表按会话 id 索引，会出现重复项或需要主根去引用子根。

**代价（必须写进文案）**：B 根里看不到 `.dsh/`。用户在 B 根找不到「刚才的对话记录」不是 bug。缓解手段是把「记录锚定在主根」写进面板通知（`multiRootNoticeText` 已在，改文案）。

### D2 信任白名单保持一份、窗口级

**理由**

1. 规则形状是「程序 + 前两 token」（`trust.ts:59` `buildRuleForCommand`），**脱敏后不含任何路径信息** —— 它天生没有「属于哪个根」的维度。要按根隔离，只能给每条规则加 `roots` 字段，旧规则面临「算哪个根」的迁移问题。
2. 粒度与 VSCode 自身的 Workspace Trust 对齐：多根窗口里 `workspace.isTrusted` 是窗口级（所有 folder 都可信才为 true），`workspaceTrust.ts` 已经按这个语义实现。信任白名单比它更严反而会造成「同一窗口里两种信任口径」。

**风险（反向理由，需用户拍板）**：在 A 根批准 `npm run build`，到 B 根执行同一命令免审批。若两个 folder 一个是生产仓库、一个是待审计代码，这个口子会被认为过宽。

**若用户否决**：改法是给 `TrustRuleData` 加 `roots?: string[]`（缺省 = 任意根，向后兼容），`isTrusted(command)` 变 `isTrusted(command, cwd)`，`TrustStore.matches` 多一个根参数；`trustCommands.ts` 的规则列表要按根分组展示。工作量约 +120 行 + UI 改动，可独立成一轮。

### D3 回滚不加分组维度

`sessionSnapshot` 的 `index.json` 存的是**绝对路径**，一次会话一组。多根后同一 `index.json` 里同时有 A 根和 B 根的路径是正确状态，不需要分组。唯一要改的是还原前的越界复核（`sessionSnapshot.ts:271`）：从「在 `workspaceRoot` 内」改成「在任一 allowed root 内」，否则 B 根的文件会被判越界跳过 —— **表现为「回滚报告里 B 根文件全部 failed」**，比不回滚更误导。

## 3. 数据模型

```ts
// src/workspaceRoot.ts —— 只加字段，不引入新的「scope」包装类型：
// 多根在 daemon 里以 `readonly string[]` 流动，少一层包装就少一处能写错的地方。
export type WorkspaceRootResolution =
  | { ok: true; root: string; roots: string[]; folderCount: number }
  | { ok: false; reason: string };
```

```ts
// src/daemon/paths.ts
/** 单值或根列表。单值行为与 assertPathInside 逐字节一致。 */
export type RootSpec = string | readonly string[];

/** 多根入口：返回命中的根，便于调用方决定 cwd / 报错文案。 */
export function assertPathInsideAny(
  roots: readonly string[],
  target: string,
): { resolved: string; root: string };
```

**约束（防止多根渗进 83 处调用点）**

- `assertPathInside(root, target)` **签名与语义一律不动**：7 个调用点里 **5 个**在各自模块内部改走 `assertPathInsideAny`，另 **2 个**（两处 `allowedDirs` 收窄）连函数都不用换 —— 它们是「在已判定的根里再收窄」，与根有几个无关。
- `RootSpec` 的**出入口只有 4 个**：`tools.resolveTarget`、`serverGuards.resolvePathWithin`、`sandbox.confineCwd`、`sessionSnapshot.restore`。四者内部 `Array.isArray` 分流，单值直接走原 `assertPathInside`。
- `AgentContext.workspaceRoot: string` **保留**（= 主根），新增可选 `workspaceRoots?: readonly string[]`。这样 `agent.ts` / `realAgent.ts` 里所有 `path.join(ctx.workspaceRoot, …)` 这类兜底与文案都不用动。
- 相对路径：`assertPathInsideAny` 内按 `roots[0]` 解析，**不做「猜最像的那个」** —— 猜测会让同一个 prompt 在不同机器上落到不同根。

## 4. 改动清单（按依赖顺序）

**A. 底座（不动任何调用点，行为不变）**

1. `src/workspaceRoot.ts`：`resolveWorkspaceRoot` 增返 `roots: string[]`（`root` 保留 = `roots[0]`，向后兼容）。**`multiRootNoticeText` 的文案改动挪到 S2**：S1 不动行为，此时若把文案写成「可读写全部 N 个文件夹」，读写却仍只到主根 —— 文案提前承诺，用户按它去 B 根操作就会撞越界。文案必须与行为同一轮落地。
2. `src/daemon/paths.ts`：新增 `RootSpec` + `assertPathInsideAny`。越界文案在单根时保持原文（有单测钉着），多根时列出全部根。
3. `src/daemon/paths.test.ts`：新增 6 例（第一个根命中 / 第二个根命中 / 全不命中 / 相对路径落主根 / 大小写与短名 / 空列表）。

**B. daemon 装配**

4. `src/daemon/index.ts`：`--workspace` 可重复出现，收集为 `workspace: string[]`；`workspace[0]` 为主根，`ensureDshDir` / 日志 / 端口文件仍取 `workspace[0]`；端口文件内容加 `workspaces` 字段（旧读者忽略未知字段，不算破坏）。
5. `src/daemon/server.ts`：`DaemonServerOptions` 增可选 `workspaceRoots?: string[]`（缺省 `[workspaceRoot]`）；`SessionManager` / `TrajectoryStore` / `TrustStore` / `MemoryStore` / `SessionSnapshotStore` 的路径**全部继续取主根**；`detectSandbox(primary, roots)`；`AgentContext` 填 `workspaceRoots`；`resolvePathWithin` 改传 `RootSpec`；`initialize` 增加一致性校验（声明与 argv 不一致 → `warn` 并继续用 argv，不报错，避免旧客户端被拒）。
6. `src/daemon/sandbox.ts`：`confineCwd` 接 `RootSpec`；`BwrapSandbox` 对**每个根**都 `--bind`（顺序：`--tmpfs /tmp` → 逐个 `--bind root root` → `--chdir`）。

**C. 工具通路（收敛在 4 个出入口）**

7. `src/daemon/tools.ts`：`resolveTarget` / `listDirectory` / `readTextFile` / `writeTextFile` / `deleteFile` / `globFiles` / `grepFiles` / `checkPatchConflict` 的 `root` 参数类型放宽为 `RootSpec`（实现只改 `resolveTarget` 一处分流，其余是签名透传）。
8. `src/daemon/agent.ts`：`safeResolve` 用 `ctx.workspaceRoots ?? ctx.workspaceRoot`；`makePatchEnv` 传 `RootSpec`。
9. `src/daemon/realAgent.ts`：`list_dir` / `grep` / `glob` / `resolveTarget` 四处传 `ctx.workspaceRoots ?? ctx.workspaceRoot`；`executeCommand` 的 cwd 保持 `ctx.workspaceRoot`（主根）。
10. `src/daemon/sessionSnapshot.ts`：restore 的复核改多根（D3）。

**D. 扩展侧 / 协议 / 文案**

11. `shared/protocol.ts`：`InitializeParams` 增 `workspaceRoots?: string[]`（文档注释写明「可选、以 daemon 启动参数为准」）。
12. `src/daemonManager.ts`：`workspaceRoot` 字段保留为主根，新增 `workspaceRoots`；`spawnBundled` 传多个 `--workspace`；`spawnExternal`（`dsh.daemon.command`）**仍只把 `{workspace}` 替换为主根** —— 外部 daemon 的 CLI 契约不受本项目控制，替它假设一个多根参数是错的；端口文件探测仍按主根。
13. `src/webviewPanel.ts`：`resolveHistoryFile` / `postMultiRootNoticeIfNeeded` / 回滚短路径改用 `ws.roots`（短路径要能缩短**任一**根下的路径，否则 B 根的文件在通知里显示全路径）。
14. 文档：`PROTOCOL.md`（`initialize.workspaceRoots`）、`README.md`（多根行为一句话）、`CHANGELOG.md`、`docs/project-review.md`（本条移出「仍未实现」）、`docs/vscode-platform-audit.md:148`（原文写「各自决定锚定哪个根」，本次结论是「统一锚定主根」，要改）。

## 5. 分阶段与验收

### S0 体积预算（已完成，PR #63）

实测基线（2026-11-17，`main` @ `3c7feb5`，`npm run check:package`）：

```
[checkPackage] 清单 36 个文件，VSIX 338.3 KB
```

门槛 340 KB → **余量 1.7 KB**，而本轮预计新增 100~150 行源码（估 2~4 KB）。即**按当前体积，S2 一落地就会撞线**。

因此 S0 不是可选项：先做体积治理（候选按优先级：① `.vscodeignore` 是否还有可剔的非运行必需文件；② `media/` 里是否有未引用的资源；③ 是否能把测试专用的导出从产物里摇掉），**不调 340 KB 门槛** —— 门槛的职责是「发现意外膨胀」，调高一次就会调高第二次。

**已完成（PR #63）**：命中候选 ①。`out/daemon/model.js` 与 `out/daemon/toolcall.js` 只服务 `scripts/smokeReal.js`（`scripts/**` 不入包），而运行期的 `out/daemon/index.js` 已把二者完整 bundle 进去 —— 包里等于存了两遍。排除后 **36 → 34 个文件、338.3 → 328.4 KB**，余量回到 11.6 KB，源码零改动。

### S1 底座（不动行为）

范围：A 组 1~3。验收：

- `resolveWorkspaceRoot` 的新字段有单测；`root` 与 `roots[0]` 恒等有单测钉住；
- `assertPathInsideAny` 6 例全绿，且 `paths.test.ts` 里 `assertPathInside` 的既有用例**零改动**仍全绿（证明单根语义未漂移）；
- 全量单测通过，无调用点变更 → 冒烟结果与 S0 基线逐条一致。

**已完成（2026-11-17，分支 `feat/multi-root-s1`）**：`assertPathInsideAny` 新增 8 例（第一个根 / 第二个根 / 全不命中 / 相对路径落主根 / `..` 折返写法 / Windows 大小写 / 空列表 / 单根文案与 `assertPathInside` 逐字一致），`resolveWorkspaceRoot` 新增 1 例钉住 `root ≡ roots[0]`。全量 **46 文件 946 例**全绿（基线 937 + 9），`checkPackage` 34 文件 328.4 KB 与 S0 基线持平（增量被 minify 吸收），`assertPathInside` 的既有用例一行未改。**调用点零变更**。

### S2 装配 + 通路

范围：B、C 组。验收：

- 手写集成：两个临时目录 A/B，`initialize` 带 `workspaceRoots`，`read_file` 在 B 根成功、在第三方目录报 `-32012`；
- `write_file` / `patch` 在 B 根成功，且 `.dsh/` **只出现在 A**（`ls A/.dsh B/.dsh` 断言）；
- `sessionSnapshot` 还原跨 A/B 的文件：`report.restored` 同时包含两个根下的路径；
- `confineCwd` 的 cwd 落在 B 根时命令能跑（ProcessSandbox）；Linux + bwrap 由 CI 的 ubuntu job 覆盖（既有 smoke 会走 bwrap）；
- 越界文案在多根时列出全部根（用真实函数跑一遍文案，不只断言 `toThrow`）。

**已完成（2026-11-19，分支 `feat/multi-root-s2`）**：范围 B、C 组全部落地，验收改为**自动化**（`scripts/smoke.js` 新增「10.9 多根工作区」小节，7 条断言）而不是一次性手写：

| 验收点 | 落地方式 |
| --- | --- |
| B 根可读 | smoke：`file.read` 读 B 根成功 |
| 第三方目录仍拒 | smoke：`-32012`，且文案同时含 A 与 B |
| B 根可写 | smoke：`session.send` → `file.patch.pending` → 接受 → 磁盘已变（走 `makePatchEnv`，与 `file.read` 不同通路） |
| `.dsh/` 只在主根 | smoke：`fs.existsSync(A/.dsh)` 真、`B/.dsh` 假 |
| 跨根回滚 | 单测：`sessionSnapshot` 一例跨两根还原、一例未声明时仍判越界 |
| `confineCwd` 落 B 根 | 单测：命中第二根返回 realpath，越界回退**主根** |
| 越界文案列全部根 | 单测 + smoke 双份 |

新增两个纯函数：`paths.primaryRoot()`（"默认目录"收敛点）、`serverGuards.rootDeclarationWarning()`（声明与 argv 不一致时告警，修掉「只校验非空」的既有缺陷）。`--workspace` 现可重复，端口文件新增 `workspaces` 字段（`workspace` 保留为主根，旧读者不受影响）。

### S3 协议 + 扩展侧 + 文案

范围：D 组。验收：

- 旧客户端（不带 `workspaceRoots`）行为与 S2 之前完全一致（用 `smokeProtocol.js` 的既有用例作回归）；
- 面板通知文案在 340px 侧栏不顶出边界（`npm run ui:preview` 目视，同 P2 的做法）；
- README / PROTOCOL / CHANGELOG / project-review 四处一致。

## 6. 明确不做

- **每根一份 `.dsh/`**：见 D1。
- **每根一个 daemon**：一个窗口一个 daemon 是端口文件、单 token、单 trust store 的前提，改它等于重写生命周期。
- **动态增删根**（`onDidChangeWorkspaceFolders` 后热更新 scope）：本阶段只在 `start()` 解析一次。用户增删 folder 后需重载窗口 —— 与现在「改 `daemon.command` 需重启」同级别，写进文档即可。
- **`allowedDirs` 语义变化**：它仍是客户端主动收窄，与根的多少无关。
- **外部 daemon 的多根支持**：`dsh.daemon.command` 的 `{workspace}` 仍只替换主根。要不要加 `{workspaces}` 这类占位符，取决于有没有第三方 daemon 真的实现它 —— 现在没有，加了就是凭空发明契约。
- **per-root 命令 cwd**：`bash_execute` 的 schema 只有 `command`，加 `cwd` 是新增能力，见 §7。

## 7. 已知边界（写给未来的自己）

- **命令初始 cwd 固定主根，但不是硬边界。** `ProcessSandbox` 只钳初始 cwd，命令内部 `cd D:/b && …` 照样能进 B 根 —— 这是既有事实（无 OS 级隔离时无法拦住），本轮不改变它。Linux + bwrap 下因为 `--ro-bind / /` 而写不进去，**平台间不一致也是既有事实**，不要在文档里假装一致。
- **`initialize.workspaceRoot` 的一致性校验只 warn 不拒**：旧客户端可能传规范路径的另一种写法（大小写/短名），硬拒会把正常连接打断。真正的裁决点始终是 argv。
- **Windows 8.3 短名**：多根比较必须走 `pathKey` / realpath，不能用字符串前缀 —— `C:\PROGRA~1` 与 `C:\Program Files` 是同一个根。
- **多根里有根不可解析时跳过它，不是整体报错**（S1 已按此实现）：用户可能在窗口打开后删掉 / 改名 / 断开某个文件夹。此时其余根必须照常可用 —— 「删了一个无关文件夹，整个 Agent 都不能读写」比越界更难向用户解释。只有全部根都不可解析才报错。
- **`assertPathInsideAny` 的返回值里 `root` 是调用方声明的写法，不是 realpath 结果**：它会进错误文案与 cwd，Windows 上 realpath 可能带 UNC 前缀，给用户看很难认。判定仍用 canonical 值，两者不要混用。
