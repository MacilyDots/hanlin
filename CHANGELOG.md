# Changelog

All notable changes to **Hanlin (王朝 · 翰林院)** are documented in this file.

## [0.1.0] - 2027-01-01

Initial unified public release shipping both the **Desktop Edition (`desktop/`, Node.js 24+)** and the **Lightweight CLI / MCP Edition (`python/`, Python 3.11+)** in a single zero-dependency monorepo.

### Added
- **11 Read-Only Conversation Adapters** (shared contract across Node & Python):
  - `codex`, `claude_code`, `gemini_cli`, `dsh` (`.jsonl` & `.jsonl.zstd`), `antigravity`, `cursor` (read-only `state.vscdb`), `cline` (Cline / Roo Code), `chatgpt_official`, `chatgpt_incremental`, `claude_export`, and `dot` (evidence lookup only).
- **Zero-Model-First Onboarding & Auto-Discovery**:
  - Read-only discovery of local AI tools, workspaces, existing local memory files (`CLAUDE.md`, `.cursorrules`, `.cursor/rules/*.mdc`, `mnemon`), and localhost gateways (Magpie / Ollama / `OPENAI_BASE_URL`).
  - Deterministic memory classification (`M0`–`M4`) with best-effort FTS5 traceability into an isolated `Pending` review queue.
  - Non-destructive `config.json` merge with automatic timestamped backup when upgrading an existing vault.
- **One-Click Multi-Host MCP Auto-Connect** (Desktop UI Step 3 + Python `hanlin connect`):
  - Discovers up to 8 local MCP hosts (`cursor`, `claude_desktop`, `claude_code`, `codex`, `gemini_cli`, `windsurf`, `cline`, `roo_code`).
  - Supports dry-run preview, exclusive backup before mutation, comment-preserving TOML merge for Codex, and fail-closed JSON merge.
- **Standalone Desktop Review Console (`desktop/`)**:
  - Pure Star Sea view with smooth zoom-in camera, edge-aware labels, and hover deduplication.
  - Qinghua Porcelain White & Xuanqing Starry Night themes, bundled Ming serif WOFF2 subset (`Hanlin Ming`), `03 / FAMILY SEAL` brand mark, and global typography switching.
  - Wangchao-series unstyled primitives, `Ctrl+K` Command Palette (令匣), frosted-glass popover settings, and silent 30-minute periodic scan control.
- **Wangchao Protocol v1 MCP & Fail-Closed Security**:
  - Unified `wangchao/v1` MCP metadata (`_meta`), `--profile` tool scoping (`hanlin-compact`, `hanlin-readonly`, `hanlin-only`, `full`), monotonic session revocation, and loopback-only HTTP console hardening.
