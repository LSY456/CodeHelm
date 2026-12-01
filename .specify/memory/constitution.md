<!--
Sync Impact Report
- Version change: template -> 1.0.0
- Modified principles: Initialized Principles I through V from CodeHelm architecture and security baselines
- Added sections: Security & Packaging Constraints, Development Workflow & Quality Gates
- Removed sections: None
- Follow-up TODOs: None
-->

# CodeHelm Constitution

## Core Principles

### I. Single-Core Headless Daemon & Open Protocol First
All core Agent capabilities MUST live in the standalone local daemon (`src/daemon/`) rather than inside any editor host or UI shell. Client surfaces (VS Code extension, local Web workbench, and future desktop shells) MUST communicate with the daemon exclusively through the versioned JSON-RPC 2.0 over WebSocket contract defined in `shared/protocol.ts` and `PROTOCOL.md`. New protocol capabilities MUST negotiate cleanly via `initialize` capabilities and remain backward compatible with third-party daemon implementations such as `examples/python-daemon/codehelm_daemon.py`.

### II. Fail-Closed Local Security & Human-in-the-Loop Control
Security checks MUST fail closed on every boundary. The daemon MUST bind only to `127.0.0.1` with per-process random Bearer token authentication and strict `Origin` / `Host` validation. All file operations MUST pass canonical path resolution (`fs.realpathSync`) blocking symlink escapes, `..` traversal, NUL bytes, Windows ADS, and Windows reserved device names. Shell execution MUST enforce built-in deny rules, explicit approval for risky or compound commands, minimized environments, and process-tree timeouts. File mutations MUST pass Diff review before disk writes and record shadow snapshots with write fingerprints for safe session-level rollback.

### III. Minimal Dependencies & Lean Footprint
Runtime dependencies MUST remain minimal (currently `ws` only for the VS Code extension runtime); any new runtime dependency MUST be justified with supply-chain and bundle-size impact analysis before adoption. Packaging MUST pass `scripts/checkPackage.js` without leaking source files, specs, local agent metadata, or sourcemaps into the VSIX. CodeHelm MUST ship with zero telemetry and keep local user data strictly on-device.

### IV. Test-First Verification & Honest Observability
Every change affecting path guards, command classification, secrets, rollback, or protocol contracts MUST include targeted Vitest unit tests. End-to-end protocol behavior MUST be verified by `npm run smoke` and `npm run smoke:protocol`. Errors MUST be reported honestly with typed error codes or explicit debug logs rather than silently swallowed. Persisted trajectories MUST redact credentials before writing to `.codehelm/`.

### V. Incremental Vertical Slices
Complex roadmap work MUST be split into small, independently testable, and releasable specs under `specs/<NNN>-<slug>/`. Each slice MUST preserve existing workflows and pass the full verification suite before the next slice begins. Speculative rewrites or unrequested scope expansion are prohibited.

## Security & Packaging Constraints

- Development and Spec Kit directories (`.specify/`, `.agents/`, `specs/`, `.diffsonar/`, `.cursor/`, `.workbuddy/`) MUST stay excluded from published VSIX artifacts via `.vscodeignore` and `scripts/checkPackage.js`.
- External tool integrations such as MCP servers MUST treat remote tool outputs as untrusted data and route risky or side-effecting calls through the same approval and trajectory audit pipeline as built-in tools.
- Credentials MUST NEVER be stored in plaintext workspace configuration files or emitted in logs and trajectories.

## Development Workflow & Quality Gates

- Feature work follows the Spec Kit SDD loop: constitution -> specify -> clarify (when ambiguous) -> plan -> tasks -> implement -> converge.
- Before claiming any implementation slice complete, `npm run check` (`check:workflows`, `format:check`, `lint`, `typecheck`, `typecheck:web`, `build`, `test`, `smoke`, `check:package`) and `npm run smoke:protocol` MUST pass with zero errors.
- Changes are drafted and verified locally first; git pushes, tags, pull requests, and marketplace releases require explicit user confirmation.

## Governance

This constitution supersedes ad-hoc engineering practices for all specs, plans, and code reviews in CodeHelm. Amendments MUST update the semantic version (`MAJOR` for incompatible principle removals or redefinitions, `MINOR` for new principles or expanded gates, `PATCH` for clarifications), record the amendment date in ISO `YYYY-MM-DD` format, and be reviewed alongside the PR that introduces them. Every Spec Kit plan and convergence check MUST verify compliance against Principles I through V.

**Version**: 1.0.0 | **Ratified**: 2026-11-29 | **Last Amended**: 2026-11-29
