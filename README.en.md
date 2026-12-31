<p align="center">
  <img src="./assets/hanlin-banner.png" alt="Wangchao · Hanlin" width="100%">
</p>

<h1 align="center">Wangchao · Hanlin (翰林院)</h1>

<p align="center">
  Local-first, verifiable cross-agent conversation archive &amp; human-governed memory console · Unified Desktop (Node 24+) &amp; Lightweight CLI/MCP (Python 3.11+) monorepo
</p>

<p align="center">
  <img src="https://img.shields.io/badge/release-v0.1.0-1D3545?style=flat-square" alt="release v0.1.0">
  <img src="https://img.shields.io/badge/license-MIT-B88224?style=flat-square" alt="license MIT">
  <img src="https://img.shields.io/badge/desktop-Node.js%2024%2B-215075?style=flat-square" alt="Node.js 24+">
  <img src="https://img.shields.io/badge/cli%20%2F%20mcp-Python%203.11%2B-1E7A62?style=flat-square" alt="Python 3.11+">
  <img src="https://img.shields.io/badge/protocol-Wangchao%20v1-A83228?style=flat-square" alt="Wangchao Protocol v1">
</p>

<p align="center">
  <a href="./README.md">简体中文</a> | <strong>English</strong>
</p>

---

**Hanlin** is a zero-dependency, local-first memory vault and cross-agent conversation archive speaking **Wangchao Protocol v1 MCP**. It starts **zero-model-first**: no cloud account and no API key required to index conversations from 11 read-only sources (Codex, Claude Code, Cursor, Gemini CLI, Cline/Roo Code, DSH, Antigravity, ChatGPT/Claude exports, and Dot), search them via SQLite FTS5, trace verbatim evidence, govern memory proposals through an isolated `Pending` queue, and connect local AI clients in one click.

## UI Preview (v0.1.0 Live Render · Synthetic Data Only)

All screenshots are rendered directly from the `v0.1.0` standalone console using synthetic demo entries only.

<table>
  <tr>
    <th width="50%">Star Sea (Dark) · Pure Constellation &amp; Smooth Zoom</th>
    <th width="50%">Spine Wall (Light) · Bundled Ming Typography</th>
  </tr>
  <tr>
    <td><img src="./assets/showcase-starmap.png" alt="Star Sea view" width="100%"></td>
    <td><img src="./assets/showcase-spines.png" alt="Spine Wall view" width="100%"></td>
  </tr>
  <tr>
    <th>Frosted Settings · 11 Sources &amp; Periodic Scan</th>
    <th>Onboarding Wizard · One-Click Multi-Host MCP Connect</th>
  </tr>
  <tr>
    <td><img src="./assets/showcase-settings.png" alt="Settings popover" width="100%"></td>
    <td><img src="./assets/showcase-onboarding-mcp.png" alt="Onboarding MCP connect" width="100%"></td>
  </tr>
</table>

## Choose Your Edition

Both editions share the exact same SQLite archive format, 11 read-only adapters, and Wangchao v1 MCP contract (verified by cross-language shadow tests):

| Feature | Desktop Edition (`desktop/`) | Python Edition (`python/`) |
|---|---|---|
| Runtime | Node.js 24+ (zero npm deps) | Python 3.11+ (stdlib only, zero pip deps) |
| Interface | Standalone review console (Star Sea, Spine Wall, Dossiers, `Ctrl+K` Command Palette, Onboarding Wizard) | Terminal CLI &amp; interactive `proposals triage` |
| One-Click MCP Connect | Built into Onboarding Step 3 (preview + exclusive backup + atomic merge) | `hanlin connect --discover / --apply` |
| Best For | Desktop users wanting visual review &amp; one-click setup (**Recommended**) | Headless servers, WSL, terminal workflows &amp; Python integration |

## Quick Start

### Desktop Edition (Node.js 24+)

```bash
cd desktop
node --no-warnings=ExperimentalWarning tools/hanlin-ui.mjs --data-dir "/path/to/hanlin-memory"
```

Open Settings → **探测与接入** (or press `Ctrl+K`) to run the 3-step onboarding wizard and safely connect installed local MCP clients (Cursor, Claude Desktop, Claude Code, Codex, Gemini CLI, Windsurf, Cline, Roo Code).

### Python Edition (Python 3.11+)

```bash
cd python
pip install .
hanlin onboarding --dry-run
hanlin onboarding
hanlin connect --discover
hanlin connect --target cursor --target codex --apply
hanlin proposals triage --reviewer your-name
```

## Security &amp; Privacy Guarantees

- **100% local &amp; read-only archives**: Hanlin never modifies or deletes source client logs.
- **Human-in-the-loop governance**: External agents can only submit to an isolated `Pending` queue; human approval is required for promotion.
- **Fail-closed revocation &amp; path guards**: Revoked sessions are immediately blocked; symlinks, `.env`, `.ssh`, `.aws`, and credential directories are rejected; all config mutations create exclusive timestamped backups before atomic replacement.
- **No plaintext secrets on disk**: API keys are never persisted in configs, logs, or memory stores.

## Documentation

- [Chinese Full Documentation (简体中文完整文档)](./README.md)
- [MCP Guide](./docs/MCP-GUIDE.md) · [API Contract](./docs/API-CONTRACT.md) · [Third-Party Licenses](./docs/THIRD-PARTY-LICENSES.md) · [Changelog](./CHANGELOG.md) · [MIT License](./LICENSE)
