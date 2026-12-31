# Hanlin 0.1.0 MCP stdio 指南

正式只读入口使用固定项目。宿主可直接指定已安装的启动器绝对路径：

```powershell
python -I -B '<程序目录>\hanlin-entry.py' --data-root '<绝对数据目录>' --config '<绝对配置>' --project '<项目 ID>' mcp --read-only
```

若允许外部 Agent 同时提交待审候选记忆（只写入隔离待审队列、不修改 `memory.json` 且绝不自动生效），追加 `--allow-propose`：

```powershell
python -I -B '<程序目录>\hanlin-entry.py' --data-root '<绝对数据目录>' --config '<绝对配置>' --project '<项目 ID>' mcp --read-only --allow-propose
```

`initialize` 使用 `protocolVersion: "2025-11-25"`、`capabilities: {}`、客户端名称/版本；收到结果后发送 `notifications/initialized`，再发 `ping`、`tools/list` 或 `tools/call`。服务支持版本 `2024-11-05`、`2025-03-26`、`2025-06-18`、`2025-11-25`。stdout 只输出协议消息，错误为 JSON-RPC error 或 `isError: true` 的工具结果。

## 十四个工具与输出安全模式

`tools/list` 为全部 14 个工具声明 `_meta["alma/outputSafetyMode"]`（兼容 MCP `2024-11-05` 至 `2025-11-25`）：原文/回执/精确详情通道标记为 `"exact"`，列表/搜索/交接紧凑通道标记为 `"compact"`。

| 工具 | `_meta["alma/outputSafetyMode"]` | 必填参数 | 可选参数 | 语义 |
| --- | --- | --- | --- | --- |
| `list_sources` | `exact` | — | `provider` | 仅列授权配置内的来源 |
| `list_conversations` | `compact` | — | `provider`、`source_id`、`offset`、`limit` | 可见会话分页 |
| `get_conversation` | `exact` | `provider`、`conversation_id` | `source_id` | 会话元数据 |
| `get_messages` | `exact` | `provider`、`conversation_id` | `source_id`、`start`、`end`、`track`、`revision`、`offset`、`limit`、`content_offset`、`content_limit`、`max_response_chars` | 指定序号范围消息；超长正文或整页超安全预算时自保分片并返回 `truncated`、`content_sha256` 与续读游标 |
| `search_messages` | `compact` | `query` | `provider`、`source_id`、`conversation_id`、`offset`、`limit`、`include_preview` | 只在可见消息检索（可选 `include_preview=true` 返回脱敏短摘录与会话标题） |
| `trace_evidence` | `exact` | `provider`、`conversation_id`、`node_key` | `source_id`、`revision`、`content_offset`、`content_limit` | 完整逐字核验原档后返回原文、来源哈希与当前位置；超长原文自保分片并支持按 `content_offset` 续读 |
| `list_memories` | `compact` | — | `project_id`、`layer`、`kind`、`offset`、`limit` | 仅列 `memory_store` 授权项目内已批准生效记忆；组装期零 LLM 去重并返回 `deduped_count` |
| `search_memories` | `compact` | `query` | `project_id`、`layer`、`kind`、`offset`、`limit` | 按关键词检索授权项目内已批准生效记忆；组装期零 LLM 去重并返回 `deduped_count` |
| `get_memory` | `exact` | `memory_id` | `content_offset`、`content_limit` | 读取单条已批准生效记忆详情与来源引用；超长正文支持分片续读 |
| `propose_memory` | `exact` | `project_id`、`layer`、`kind`、`title`、`content` | `rationale`、`source_provider`、`source_id`、`conversation_id`、`node_key`、`agent_name` | 提交候选记忆到隔离待审队列（不自动生效）；启动须 `--allow-propose` |
| `refresh_source` | `exact` | `provider`、`source_id` | — | 刷新指定来源；启动须 `--allow-refresh` |
| `get_scan_status` | `exact` | — | `provider`、`source_id` | 扫描回执 |
| `get_service_health` | `exact` | — | — | 版本、完整性/FTS 可用性、传输、记忆库与撤权状态 |
| `get_project_handoff` | `compact` | — | `project_id`、`recent_limit`、`include_markdown` | 读取跨端项目现状、本机活跃端与紧凑交接块；组装期零 LLM 去重并返回 `deduped_count` |

`--read-only` 要求配置中有 `"strict_scope": true`，每个来源绑定项目与具体会话，官方 ChatGPT 包还要固定 SHA-256。Dot 保持 `unknown`，只支持定向消息回读与证据定位。`--read-only` 隐藏 `refresh_source`（且未带 `--allow-propose` 时隐藏 `propose_memory`），直接请求分别返回 `REFRESH_DISABLED` / `PROPOSE_DISABLED`。适配器调用只读工具时须显式列出白名单。

## 自保防截断与分片续读

不假设宿主会解析私有 `_meta`，`get_messages`、`trace_evidence`、`get_memory` 均由服务端自保控制输出上界（默认单条 `12000` 字符 / `24000` UTF-8 字节；`get_messages` 单页默认 `20000` 字符 / `36000` 正文字节 / `44000` JSON 字节）：

1. 正常长度响应返回 `truncated: false`，兼容既有调用方默认参数。
2. 当单条原文超限时，返回有界逐字片段、`truncated: true`、完整原文的 `content_sha256`、`content_offset`、`content_returned_chars`、`content_total_chars`、`next_content_offset` 与 `continuation`。调用方按 `next_content_offset` 循环续读至 `next_content_offset: null` 即可无损拼回完整原文，并用 `content_sha256` 校验完整性。
3. 当 `get_messages` 单页多条合计超出页预算时，服务端优先在消息边界提前分页，返回 `truncated: true`、`returned`、`next_offset` 与 `continuation: {"mode":"message_page","offset":...,"limit":...}`；单条本身超限时返回该条逐字分片及 `continuation: {"mode":"content_chunk",...}`。

## 召回与交接确定性去重

`list_memories`、`search_memories`、`get_project_handoff` 在返回前对已授权且未撤权的条目做零 LLM 文本指纹去重（规范化全半角、大小写、中英文标点与空白），保留高优先级/较新已批准条目：

- 顶层显式返回 `deduped_count`（`get_project_handoff` 另含 `dedup_breakdown`）。
- 任何被折叠条目的来源证据引用绝不静默丢弃：胜出条目附带 `deduped_ids` 与 `merged_sources`（含 `memory_id`、`source`、`evidence_hint` 等）；`get_project_handoff` 同时保留 `merged_anchors` 与 `merged_sessions`。

## 结果与拒绝

成功工具结果为 `content:[{type:"text",text:"<JSON>"}]`、`isError:false`。查询拒绝是明确的 `error.code`，例如撤权后 `ACCESS_DENIED`；不是 `items: []` 的成功。不得把工具解析失败或进程退出改成空列表。`trace_evidence` 来源仍获授权时返回 `original_text_verified`、`whole_source_digest_matches`、消息与当前位置；来源增长或撤权时须保守拒绝/降级。

## 最小客户端顺序

1. 启动并通过 stderr 保留诊断（stdout 仅协议）。
2. `initialize` → 通知 `notifications/initialized` → `tools/list`。
3. `tools/call` 指定工具/参数，校验响应 JSON 和 `isError`。
4. 进程退出、模块缺失、超时或畸形响应均报告 `SERVICE_UNAVAILABLE`，不伪造成功。
5. 退出时关闭 stdin 并等待子进程结束；stdio MCP 无网络监听端口。

外部宿主的适配器由集成方自行维护；本仓库提供上述 stdio 协议入口与工具契约。
