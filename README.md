<p align="center">
  <img src="./assets/hanlin-banner.png" alt="王朝 · 翰林院（Hanlin）" width="100%">
</p>

<h1 align="center">王朝 · 翰林院（Hanlin）</h1>

<p align="center">
  面向多端 AI 工具的纯本地可溯源记忆底座与独立审阅台 · 桌面版（Node 24+）与轻量版（Python 3.11+）同仓双发
</p>

<p align="center">
  <img src="https://img.shields.io/badge/release-v0.1.0-1D3545?style=flat-square" alt="release v0.1.0">
  <img src="https://img.shields.io/badge/license-MIT-B88224?style=flat-square" alt="license MIT">
  <img src="https://img.shields.io/badge/desktop-Node.js%2024%2B-215075?style=flat-square" alt="Node.js 24+">
  <img src="https://img.shields.io/badge/cli%20%2F%20mcp-Python%203.11%2B-1E7A62?style=flat-square" alt="Python 3.11+">
  <img src="https://img.shields.io/badge/protocol-Wangchao%20v1-A83228?style=flat-square" alt="Wangchao Protocol v1">
</p>

<p align="center">
  <strong>简体中文</strong> | <a href="./README.en.md">English</a>
</p>

---

**翰林院（Hanlin）** 是王朝系列的本地记忆与跨端对话归档底座（独立开源、零第三方运行时依赖）。无需云端账号，也不必先配置付费模型 API Key——**零模型功能先行**，装完即可只读归档分散在 Codex、Claude Code、Cursor、Gemini CLI、Cline/Roo、DSH、Antigravity 等 11 类来源中的历史对话，提供毫秒级 SQLite FTS5 全文检索与逐字原文溯源；所有长期记忆变动均经**隔离待审队列 + 人工批红**生效，并通过 **Wangchao v1 MCP** 一键共享给本机多端 AI 客户端。

---

## 一、界面预览（v0.1.0 实机渲染 · 仅合成数据）

以下截图均由 `v0.1.0` 独立审阅台直接运行渲染，**仅使用合成演示数据**，不含任何真实会话、私人记忆、账户密钥或本机路径。

<table>
  <tr>
    <th width="50%">玄青星夜 · 纯净星海与平滑推近</th>
    <th width="50%">青花瓷白 · 明韵书脊墙与随包明体</th>
  </tr>
  <tr>
    <td><img src="./assets/showcase-starmap.png" alt="玄青星夜纯净星海" width="100%"></td>
    <td><img src="./assets/showcase-spines.png" alt="青花瓷白明韵书脊墙" width="100%"></td>
  </tr>
  <tr>
    <th>悬浮磨砂设置 · 11 端开关与后台定时扫描</th>
    <th>入阁引导 · 备份并一键注入多端 MCP</th>
  </tr>
  <tr>
    <td><img src="./assets/showcase-settings.png" alt="悬浮磨砂设置面板" width="100%"></td>
    <td><img src="./assets/showcase-onboarding-mcp.png" alt="入阁引导一键注入多端 MCP" width="100%"></td>
  </tr>
</table>

---

## 二、桌面版 vs Python 版：按需选装

两个版本同仓同步维护、**共用同一套数据格式、11 类只读适配器与 Wangchao v1 MCP 契约**（并由跨语言影测锁死一致性），可按使用习惯任选其一，也可混用：

| 对比维度 | 桌面完整版（`desktop/`） | 轻量 CLI / MCP 版（`python/`） |
|---|---|---|
| **运行环境** | Node.js 24+（零第三方依赖） | Python 3.11+（纯标准库，零 pip 依赖） |
| **图形界面** | 自带独立审阅台（星图 / 书脊墙 / 卷宗 / 令匣 `Ctrl+K` / 悬浮设置 / 三步引导） | 纯终端 CLI（含交互式 `proposals triage` 批红审阅） |
| **只读采集适配器** | 全部 11 类（含本地定时静默扫描） | 全部 11 类（与 Node 版逐字影测一致） |
| **一键注入多端 MCP** | 引导向导第 3 步可视化勾选 + 预演 + 自动备份写入 | `hanlin connect --discover / --apply` 命令行一键注入 |
| **适用人群** | 大多数 Windows / macOS / Linux 桌面用户（**主推**） | 终端极客、WSL / 无桌面服务器、Python 自动化脚本集成 |

---

## 三、核心特性

1. **11 类只读对话适配器（绝不修改原档）**
   - 终端与桌面 Agent：`codex`、`claude_code`、`gemini_cli`、`dsh`（含 zstd）、`antigravity`
   - IDE 扩展：`cursor`（只读 `state.vscdb`，兼容 0.45+ 多布局）、`cline`（兼容 Cline / Roo Code）
   - 官方导出与定向档案：`chatgpt_official`、`chatgpt_incremental`、`claude_export`（严格模式校验固定 SHA-256）、`dot`（仅定向证据回查，不参与自动提炼）
2. **零模型优先 · 1 分钟即用**
   - 内建 SQLite WAL + FTS5 全文检索、逐字原文溯源（`trace_evidence`）与项目交接单（`get_project_handoff`），全程 $0 费用；
   - 自动探测本地记忆文件（`CLAUDE.md`、`.cursorrules`、`.cursor/rules/*.mdc`、`mnemon`），确定性归类到 `M0–M4` 层级并尽力反查原文出处，**严格只落入隔离 `Pending` 待审队列**。
3. **一键备份并注入本机多端 MCP（支持 8 类主流宿主）**
   - 自动扫描本机已安装的 **Cursor、Claude Desktop、Claude Code、OpenAI Codex CLI、Gemini CLI、Windsurf、Cline、Roo Code** 配置文件；
   - 严格执行 **「探测 → 预演确认 → 独占备份原文件 → 原子合并」**，无损保留原有注释（TOML）与其他 MCP 服务，只写入 `wangchao` 入口。
4. **防污染记忆治理与单调撤权（fail-closed）**
   - 外部 Agent 调用 `propose_memory` 只能提交 `Pending` 草案，绝不能自动写入生效记忆；
   - 支持 `--profile` 最小权限裁剪（`hanlin-compact` / `hanlin-readonly` / `hanlin-only` / `full`）；
   - 一旦撤权（`revoke`），对应会话原文与派生记忆立即拒绝交付；撤权清单损坏时自动停服保护。
5. **明代器物极简美学（桌面版）**
   - 随包内嵌常用字可变字重明体 WOFF2 子集，离线呈现稳定书卷质感；
   - 「青花瓷白 / 玄青星夜 / 跟随系统」双档主题，纯星海缩放镜头、六大语义书脊墙、令匣 `Ctrl+K` 全局键盘检索与后台 30 分钟静默定时扫描开关。

---

## 四、快速开始

### 方式 A：安装桌面完整版（Node.js 24+，推荐）

```bash
# 1. 进入桌面版目录（或直接从 Releases 下载 hanlin-0.1.0.tgz 解压）
cd desktop

# 2. 启动独立审阅台（自动打开本机浏览器，仅监听 127.0.0.1）
node --no-warnings=ExperimentalWarning tools/hanlin-ui.mjs \
  --data-dir "/path/to/your/hanlin-memory"
```

> Windows 用户也可直接运行 `desktop/tools/start-hanlin-ui.cmd --data-dir "C:\path\to\hanlin-memory"`。打开后点击右上角 **设置 → 探测与接入**（或按 `Ctrl+K` 打开 **令匣**）即可完成三步「入阁引导」与多端 MCP 一键接入。

### 方式 B：安装 Python 轻量版（Python 3.11+，无 pip 依赖）

```bash
# 1. 本地安装（或从 Releases 下载 hanlin_service-0.1.0-py3-none-any.whl 安装）
cd python
pip install .

# 2. 首次引导：先免费预演，再确认初始化与扫描
hanlin onboarding --dry-run
hanlin onboarding

# 3. 探测并一键注入本机已装 AI 客户端 MCP（默认预演，加 --apply 正式备份写入）
hanlin connect --discover
hanlin connect --target cursor --target codex          # 预演
hanlin connect --target cursor --target codex --apply  # 备份原配置并合并写入

# 4. 终端逐条批红待审记忆提案
hanlin proposals list
hanlin proposals triage --reviewer your-name
```

---

## 五、安全与隐私底线

- **零云端依赖、零遥测**：全部索引、审阅与检索均在本机完成，审阅台仅绑定回环地址 `127.0.0.1`，启用一次性启动 Token、HttpOnly Cookie、同源 `Origin` 校验与 CSP。
- **不存明文密钥**：所有配置、记忆库与日志严禁落盘明文 API Key；若启用可选的模型辅助总结，仅探测本机网关（Magpie / Ollama）或读取环境变量名，绝不静默读取第三方客户端凭证。
- **路径守卫与原子写盘**：自动过滤 `.env`、`.ssh`、`.aws`、`.gnupg`、符号链接与重解析点；修改任何配置文件前均先创建独占时间戳备份再原子替换。

---

## 六、仓库结构与路线图

```text
hanlin/
├── desktop/    # Node.js 24+ 独立审阅台、CLI、MCP 与 35 项自动化测试
├── python/     # Python 3.11+ 轻量 CLI、MCP、终端批红与 129 项单元测试
├── docs/       # 共享协议与安全文档（MCP-GUIDE / API-CONTRACT / THIRD-PARTY-LICENSES）
├── assets/     # 品牌方印 icon.svg、Banner 与纯合成数据实机预览图
└── CHANGELOG.md
```

- **当前版本 `v0.1.0`**：11 类只读适配器 + 零模型优先三步引导 + 8 类宿主 MCP 一键备份注入 + 明韵桌面审阅台（纯星海 / 书脊墙 / 卷宗 / 令匣）+ Python 轻量版双端对齐。
- **下一阶段 `v0.2.0` 规划**：声明式通用日志嗅探器（`adapter-profiles.json` + Schema Sniffer），支持通过 JSON 规则零改码接入任意未知本地 AI 工具历史记录。

### 延伸文档
- [MCP 工具与王朝 v1 协议手册](./docs/MCP-GUIDE.md)
- [CLI 与服务契约说明](./docs/API-CONTRACT.md)
- [第三方许可与字体声明](./docs/THIRD-PARTY-LICENSES.md)
- [更新日志（CHANGELOG）](./CHANGELOG.md) · [MIT 开源协议](./LICENSE)
