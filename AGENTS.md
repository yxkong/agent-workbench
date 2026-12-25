# Agent Workbench — contributor guide

## Setup and commands

Run commands from the repository root. Node.js >= 22.19.0 is required; dependencies are installed with `npm ci`.

- `npm run check` — TypeScript type check (`tsc --noEmit`).
- `npm test` — unit tests via Node built-in test runner with type stripping.
- `npm run build` — build the base frontend (`products/base`).
- `npm run cargo -- test -p workbench-host --lib` — Rust host library unit tests (`--locked`).

Temporary files belong in `.tmp/` (already gitignored). Do not commit `node_modules/`, `dist/`, or Cargo `target/` directories.

## Layout and boundaries

- `src/` contains product-agnostic UI, state, runtime, models, project/task logic, and creation skills. Keep provider-specific endpoints, billing, and credentials out of `src/`.
- `products/base/` defines the default profile and calls `workbench(profile, mark)` from `src/workbench.ts`.
- `src-tauri/workbench/` (`workbench-host` crate) is the reusable Rust host library. `src-tauri/` is the thin Tauri binary crate wiring commands and capabilities.
- `src-tauri/workbench/src/tool_setup/` holds pure tool-setup primitives: strict JSON parsing, version parsing, bounded command execution, safe file IO and atomic writes, and signed template verification. Product-specific configuration commands, journal orchestration, and UI panels belong in the consuming product layer.

## Conventions

- Follow existing code style (`.prettierrc.json`, ESM, TypeScript strict mode).
- Prefer minimal, focused changes; do not add speculative abstractions or parallel sources of truth.
- Keep tests deterministic and synthetic: never use real credentials, private domains, or personal machine paths. Be careful that URL strings containing embedded passwords trigger secret scanners; construct such negative test fixtures via concatenation if needed.
- Run `npm run check`, `npm test`, and relevant Rust tests before finishing a change.
