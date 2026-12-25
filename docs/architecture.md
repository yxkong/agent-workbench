# Architecture and base/host boundaries

## Overview

Agent Workbench separates a reusable local workbench base from host-product extensions:

1. **Frontend base (`src/`, `products/base/`)** — workspace, chat, task journal UI, model connections, executor selection, media adapter management, and office/media creation skills. It consumes the active profile assembled by `src/workbench.ts` and never requires a specific hosted account to run locally.
2. **Rust host library (`src-tauri/workbench/`, crate `workbench-host`)** — native commands, model runtime and price catalog helpers, workspace/terminal management, task store and artifact storage, export, media adapter manifest validation/execution, and `tool_setup` primitives.
3. **Desktop binary (`src-tauri/`)** — Tauri entry point registering host commands and capabilities for the base product.

## Tool setup primitives (`workbench-host::tool_setup`)

The generic, provider-independent pieces of local coding-tool configuration live in `src-tauri/workbench/src/tool_setup/`:

- `strict_json` — JSON parser wrapper rejecting duplicate keys and excessive nesting depth (depth limit 32).
- `client_version` — client version parsing.
- `detect` — version probing, bounded command output, trusted child `PATH` construction, and trusted executable resolution.
- `files` — absolute path / symlink / ownership / permission checks, private file and local catalog reads with size bounds, atomic writes, private directory creation, file locks, and platform ACL helpers.
- `templates` — built-in tool configuration templates, release index verification with caller-supplied signature domain and trust namespace (`verify_index(..., domain, namespace)`), payload hash verification, and public feed fetch helpers.

Built-in templates are stored in `src-tauri/workbench/templates/tool-setup/` so both the base crate and external consumers resolve a single canonical copy.

**Deliberately not in the generic layer**: product-specific command handlers, credential/key issuance against a hosted service, account quotas and billing, product-specific rollback journals and recovery UI, publisher trust roots and namespaces (passed in by each product), and site-specific observability or troubleshooting integrations.

## Media adapters

Media adapters are declarative JSON manifests (`src-tauri/workbench/src/media_adapters.rs` and `models/media_adapter_runtime.rs`). A manifest declares authentication kind, capabilities/modes, parameter and request mappings, response status mapping, and HTTP endpoints. The host validates the manifest with strict JSON parsing (duplicate keys rejected) and executes bounded HTTP requests; arbitrary user JavaScript is not executed.

A host product that needs a built-in provider manifest can define it in its own crate and register it through its product profile, while the base distribution ships an empty built-in list and lets users import custom manifests per connection.

## Source sharing with downstream distributions

Downstream distributions that build additional products in a separate source tree may include base Rust modules directly via `#[path]` re-export wrappers when they must not add duplicate crate dependencies to lightweight targets. Wrapper modules bind product-specific error types, signature domains, and namespaces while delegating implementation to `workbench-host`.
