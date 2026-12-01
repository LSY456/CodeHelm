# Quickstart Validation Guide: 轻量代码库索引与长会话上下文自动压缩

## 1. 单元测试验证

```powershell
Set-Location "d:\DeepseekHarness\dsh_VScodePlugins"
npm test -- src/daemon/repoMap.test.ts src/daemon/contextCompaction.test.ts src/daemon/realAgent.test.ts src/configAccessor.test.ts
```

预期验证项：
- `repoMap.test.ts`：覆盖 TS/JS/Python/Go/Rust/MD 符号提取、忽略目录过滤、工作区外符号链接拒绝、增量缓存命中、提示词相关性排序、字符预算与子目录查询。
- `contextCompaction.test.ts`：覆盖结构化提取（读文件/改补丁/跑命令/结论）、`pinned` 保护、`assistant + tool*` 配对保护、连续 10 次压缩幂等单块、密钥脱敏、语义摘要成功与超时回退、`off` 模式兼容。
- `realAgent.test.ts`：覆盖首轮 Repo Map 自动注入与轨迹记录、Plan/Normal 模式下调用 `repo_map` 工具、长会话自动压缩、Plan→Execution 保留压缩摘要、HTTP 413 降级走确定性压缩。

## 2. 全套静态、运行期、冒烟与打包守卫验证

```powershell
Set-Location "d:\DeepseekHarness\dsh_VScodePlugins"
npm run check
if ($LASTEXITCODE -eq 0) { npm run smoke:protocol }
```

预期结果：
- `format:check` / `lint` / `typecheck` / `typecheck:web` 全绿；
- `vitest` 全部通过；
- `npm run smoke` 与 `npm run smoke:protocol` 全部通过；
- `npm run check:package` 通过且无 `.specify/` / `.agents/` / `specs/` 泄漏、体积在门槛内。
