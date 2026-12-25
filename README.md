# Agent Workbench

Agent Workbench is an open-source, local-first AI agent workbench built with React, TypeScript, and Tauri 2. It provides a multi-project desktop workspace for conversations, model and executor management, tool configuration, task history, approvals, and office/media creation skills.

## Highlights

- **Local-first workspace**: project directories, conversations, drafts, attachments, search, execution process, recovery, and task artifacts stored locally (SQLite journal and local files).
- **Model & executor orchestration**: model catalog, executor selection (Codex native / ACP and process harnesses), credential references, per-request approval and sandboxing hooks.
- **Tool setup engine**: bounded child-process detection, strict JSON parsing, safe file IO (symlink and permission checks, atomic writes, lock files), and minisign-verified configuration templates (`workbench-host::tool_setup`).
- **Declarative media adapters**: JSON manifests describe request/response mapping, capability modes, and endpoints without executing third-party code, with strict duplicate-key rejection and bounded download paths.
- **Built-in creation skills**: Word, Excel, PowerPoint, and offline HTML brief generation, plus extensible skill packaging and validation.

## Architecture

- `src/` — React UI, chat/session state, runtime and workflow execution, model transport, project/task management, creation flows and bundled skills (`src/creation/skills/`).
- `products/base/` — default product profile, branding, and assembly entry (`workbench(profile, mark)`).
- `src-tauri/` — Tauri shell crate (`agent-workbench`) and reusable host library `workbench-host` (`src-tauri/workbench/`).
- `src-tauri/workbench/src/tool_setup/` — pure tool-setup primitives shared with downstream host products via source reuse. Site-specific Key issuance, billing, and recovery UI remain in host products.
- `scripts/` — base product dev/build/desktop/bundle orchestration and Cargo environment helper.

See [docs/architecture.md](docs/architecture.md) for module boundaries and reuse conventions.

## Requirements

- Node.js **>= 22.19.0**
- Rust toolchain (stable) and platform prerequisites for [Tauri 2](https://v2.tauri.app/start/prerequisites/)
- macOS (primary target; code also includes Windows paths)

## Quick start

```bash
npm ci

# Type-check and run unit tests
npm run check
npm test

# Run web UI dev server or build frontend
npm run dev
npm run build

# Run Tauri desktop app (debug) or produce bundle
npm run desktop
npm run bundle

# Rust host library tests (uses workspace Cargo target under .tmp/cargo)
npm run cargo -- test -p workbench-host --lib
```

## License

Source code in this repository is licensed under the [MIT License](LICENSE), except for third-party assets which retain their own licenses (noted alongside the files and in `SOURCE.md`):

- Instrument audio samples in `src/creation/skills/audio/assets/vsco/`: VSCO 2 Community Edition, CC0 (see `CC0.txt`).
- Shore image/video material derived from Santa Rosa Island Waves by Blervis (Wikimedia Commons, CC0), plus theme CSS under its MIT-style license (`src/creation/skills/video/design/`).

If you build and redistribute an application from this code, review and comply with the license terms of all third-party Rust and npm dependencies as well.
