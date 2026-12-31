# 翰林（Hanlin Service）

**纯本地、零第三方依赖、可逐字溯源的跨端 AI 对话档案与记忆 MCP 底座（原生兼容王朝协议 v1 / Wangchao Protocol v1）。**

不需要云端账号，不需要先填 API Key，不需要装任何额外工作台——**零模型功能先行**，装完 1 分钟就能把你本机分散在各家 AI 客户端里的对话统一归档、毫秒级全文检索、逐字核验原文证据，并通过一个统一的 `"wangchao"` MCP 入口共享给任意支持 stdio MCP 的宿主。

## 核心特性

- **11 个只读来源适配器（纯 Python 标准库）**
  - 终端 Agent：`codex`、`claude_code`、`gemini_cli`、`dsh`、`antigravity`
  - IDE 扩展：`cursor`（只读 `state.vscdb`，兼容多版本布局）、`cline`（兼容 Cline 与 Roo Code）
  - 导出档案：`chatgpt_official`、`chatgpt_incremental`、`claude_export`（严格模式支持固定 SHA-256）、`dot`（仅定向证据回查）
- **零模型优先首次引导（`onboarding` / `quickstart`）**
  - 自动探测本机已安装的 Agent 与已有本地记忆文件（`CLAUDE.md`、`MEMORY.md`、`.cursorrules`、`mnemon` 等）
  - 经你确认后写入 `config.json`、初始化 SQLite FTS5 索引并执行首次扫描
  - 外部记忆按确定性规则归类到翰林 `layer/kind`，用 FTS5 尽力反查原始对话（匹配上标 `traced`，匹配不上诚实标 `imported_unverified`），**全部先进入隔离 `Pending` 队列**
  - 自动探测本机 **Magpie / Ollama** 网关或环境变量 `OPENAI_BASE_URL`；**绝不静默读取任何第三方软件的密钥文件**
- **防污染记忆治理与单调撤权**
  - 外部 Agent 通过 MCP 调 `propose_memory` 只能提交 `Pending` 候选，绝不能自动批准写入 `memory.json`
  - 本机人工使用 `proposals` 命令查看原档摘录并批红生效；一旦撤权（`revoke`），相关对话与记忆立即 `ACCESS_DENIED`
- **原生王朝协议 v1 MCP + `--profile` 裁剪**
  - 单装翰林也直接提供统一 `"wangchao"` MCP 接口，通过 `--profile` 按宿主最小权限暴露工具：
    - `hanlin-compact`（默认推荐，8 个高频工具，节省宿主上下文 token）
    - `hanlin-readonly`（纯只读 12 个工具，强制隐藏 `refresh_source` 与 `propose_memory`）
    - `hanlin-only` / `full`（全量 14 个工具）

## 快速开始

### 1. 安装（Python 3.11+，无 pip 依赖）

```bash
# 从源码目录可编辑安装（或直接用 python -B hanlin-entry.py）
pip install -e .
```

### 2. 首次启动引导（先看预览，再执行）

```bash
# 仅探测并输出计划，不落盘、不发任何模型请求
hanlin onboarding --dry-run

# 交互式确认并初始化（默认数据目录 ~/.hanlin/data）
hanlin onboarding
```

引导完成后会直接打印一段可粘贴到 Codex / Claude Desktop / Cursor / DSH 的 `"wangchao"` MCP 配置块：

```json
{
  "mcpServers": {
    "wangchao": {
      "command": "python",
      "args": [
        "-I",
        "-B",
        "/path/to/hanlin-entry.py",
        "--data-root",
        "/path/to/.hanlin/data",
        "--config",
        "/path/to/.hanlin/data/config.json",
        "--project",
        "default-project",
        "mcp",
        "--profile",
        "hanlin-compact",
        "--allow-propose"
      ]
    }
  }
}
```

### 3. 日常审阅 Pending 记忆提案

```bash
# 查看待审列表
hanlin proposals list

# 终端交互式逐条审阅（a=批准 / r=驳回 / s=跳过 / q=退出）
hanlin proposals triage --reviewer your-name

# 查看审计日志
hanlin proposals history
```

### 4. 可选：用本机网关或自定义 API 总结对话经验

若引导时检测到 **Magpie**（默认 `127.0.0.1:3425/v1`）或 **Ollama**（默认 `127.0.0.1:11434`），或配置了环境变量 `OPENAI_BASE_URL` / `OPENAI_API_KEY`，可直接触发经验提炼（结果仍只进隔离 `Pending` 队列，不自动生效）：

```bash
hanlin summarize --limit 5
```

## 常用文档

- [MCP-GUIDE.md](MCP-GUIDE.md)：14 个 MCP 工具、输出安全模式与分片续读契约
- [API-CONTRACT.md](API-CONTRACT.md)：CLI / 服务契约说明
- [DEPLOY-RUNBOOK.md](DEPLOY-RUNBOOK.md)：部署、升级、回滚与撤权单调性手册
- [ROLLBACK-RUNBOOK.md](ROLLBACK-RUNBOOK.md)：程序回滚说明
- [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md)：许可证边界

## 隐私与安全红线

- **纯本地、只读原档**：翰林从不修改或删除任何来源客户端的会话文件。
- **不落盘明文密钥**：自定义 API 只记录环境变量名（如 `OPENAI_API_KEY`），不保存密钥值。
- **先发现、后授权**：默认过滤 `.env`、`.ssh`、`.aws`、`.gnupg`、凭据目录与符号链接；所有来源须经确认写入 `config.json` 后才会扫描。
- **人工批红**：外部 MCP 与自动提炼都只能写隔离 `Pending` 队列，必须由本机人工批准后才会进入共享记忆库。
