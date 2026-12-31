# Hanlin 0.1.0 API 契约

## CLI

从项目根目录运行。`--data-root` 和 `--config` 均须为绝对路径。`--project` 将进程限制到指定项目，省略时由配置决定可见范围。

```powershell
python -B -m hanlin_service --data-root "<数据目录绝对路径>" --config "<配置文件绝对路径>" init
python -B -m hanlin_service --data-root "<数据目录绝对路径>" --config "<配置文件绝对路径>" --project demo list-sources
```

`init` 初始化空数据目录，或仅含安装器按 `-ConfigPath` 复制 `config.json` 的新数据目录；其他既有内容一律拒绝。旧归档通过配置来源后重新扫描导入。下表中的命令参数放在命令名后。

| 管理命令 | 必填参数 | 可选参数 |
| --- | --- | --- |
| `init`、`doctor`、`status`、`rebuild-index` | — | — |
| `scan` | — | `--provider`、`--source-id` |
| `backup`、`restore` | `--path` | — |
| `revoke` | `--provider`，且至少提供 `--source-id` 或 `--conversation-id` 之一 | — |

下表的工具也能从 CLI 调用。工具名中的 `_` 在 CLI 中写成 `-`，命令名兼容下划线别名。工具参数加 `--` 前缀并用连字符，例如 `get-messages --provider dsh --conversation-id example --track main`。

| 工具 | 必填参数 | 可选参数 |
| --- | --- | --- |
| `list_sources` | — | `provider` |
| `list_conversations` | — | `provider`、`source_id`、`offset`、`limit` |
| `get_conversation` | `provider`、`conversation_id` | `source_id` |
| `get_messages` | `provider`、`conversation_id` | `source_id`、`start`、`end`、`track`、`revision`、`offset`、`limit`、`content_offset`、`content_limit`、`max_response_chars` |
| `search_messages` | `query` | `provider`、`source_id`、`conversation_id`、`offset`、`limit`、`include_preview` |
| `trace_evidence` | `provider`、`conversation_id`、`node_key` | `source_id`、`revision`、`content_offset`、`content_limit` |
| `list_memories` | — | `project_id`、`layer`、`kind`、`offset`、`limit` |
| `search_memories` | `query` | `project_id`、`layer`、`kind`、`offset`、`limit` |
| `get_memory` | `memory_id` | `content_offset`、`content_limit` |
| `propose_memory` | `project_id`、`layer`、`kind`、`title`、`content` | `rationale`、`source_provider`、`source_id`、`conversation_id`、`node_key`、`agent_name` |
| `refresh_source` | `provider`、`source_id` | — |
| `get_scan_status` | — | `provider`、`source_id` |
| `get_service_health` | — | — |
| `get_project_handoff` | — | `project_id`、`recent_limit`、`include_markdown` |

`offset` 为非负整数，`limit` 为 1 到 500 的整数，`revision` 为正整数。消息位置从 1 起算，`start` 和 `end` 均含端点，每次最多覆盖 5000 个位置。`get_messages` 对闭区间内的结果再分页。`track` 接受 `all` 或 `main`。其他工具参数为字符串，`query` 长度为 1 到 500 个字符。若同一 `conversation_id` 对应多个已授权来源，传 `source_id` 消除歧义。

命令成功时写一行 JSON 到 stdout，退出码为 `0`。`scan` 报告的 `failed` 大于 `0` 时仍将报告写到 stdout，退出码为 `1`。参数解析错误写一行 `{"error":{"code":"INVALID_ARGUMENT","message":"…"}}` 到 stderr，退出码为 `2`。服务错误、I/O 错误和内部错误使用同一结构，退出码为 `1`。`--help` 和 `--version` 输出供终端阅读的文本。

## MCP stdio

```powershell
python -B -m hanlin_service --data-root "<数据目录绝对路径>" --config "<配置文件绝对路径>" --project demo mcp
```

输入输出使用 UTF-8，每行一条 JSON-RPC 2.0 消息。stdin 到达 EOF 后进程退出。服务协商 `2024-11-05`、`2025-03-26`、`2025-06-18`、`2025-11-25` 四个版本，请求其他版本时返回 `2025-11-25`。实现包含 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。通知没有响应。协商 `2025-03-26` 后也接受该版本的 JSON-RPC 批消息。

`tools/list` 返回上表九项工具。`project` 通过启动参数传入。`refresh_source` 始终在清单中，`readOnlyHint` 为 `false`。默认调用返回 `REFRESH_DISABLED`。显式运行 `mcp --allow-refresh` 后可对已授权来源发起刷新。备份、恢复、撤权等管理命令通过 CLI 执行。

`tools/call` 返回 `result.content[0].text`，内容为一份可再次解析的服务 JSON。服务错误采用 CLI 的 `error` 结构，同时设置 `result.isError` 为 `true`。传输或参数错误使用 JSON-RPC 顶层 `error`，内部异常只返回通用错误。

| JSON-RPC 错误 | 含义 |
| --- | --- |
| `-32700` / `-32600` | JSON 无法解析 / 请求封装或会话状态无效 |
| `-32601` / `-32602` | 方法不支持 / 工具或参数无效 |
| `-32603` / `-32000` | 内部错误 / 尚未完成初始化 |

将以下各行依次发送到 stdin，可验证握手、工具列表、状态调用与 EOF 退出。应收到 ID 为 `1` 至 `4` 的四行响应。

```jsonl
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"local-check","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"ping"}
{"jsonrpc":"2.0","id":3,"method":"tools/list"}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"get_service_health","arguments":{}}}
```

## 返回体与访问边界

- `list_conversations`、`get_messages`、`search_messages` 返回 `items/total/offset/limit`。`get_conversation` 返回单个会话。`list_sources` 返回当前作用域的 `items`。`get_scan_status` 返回授权来源的最新检查点和扫描回执，部分撤权的来源隐藏聚合检查点。`get_service_health` 验证配置、撤权状态、数据库版本与 FTS，其调用不刷新源。`doctor` 另检查数据库完整性、可读写权限和源指纹。
- 消息包括 `message_uid`、`node_key`、会话/来源/项目标识、父节点、`seq/main_seq`、`revision`、角色、`raw_role`、四属性、脱敏信息与证据定位。`message_uid` 由配置范围及源、会话、节点计算，同一来源的连续版本稳定。`project_id` 取配置，内容作者、决策者和生效时间留空。`search_messages` 只返回元数据，查询三个字符及以上落 FTS5 trigram 并复核字面匹配。较短查询使用字面匹配。
- Dot 保留来源定位及 `raw_role`，规范化 `sender/role=unknown`，`extraction_eligible=false`。DSH 宿主注入排除出 FTS，范围读只返回其元数据，正文为 `null`，`trace_evidence` 拒读宿主正文。未归属人机的消息不具有提炼资格。此服务无模型执行或记忆写入入口。
- `trace_evidence` 重读授权原档，返回 `original_text_verified`、`whole_source_digest_matches`、`message`、`current_locator`。对可变源逐字命中、整档改变时，后一字段为 `false`。对固定 SHA-256 的源，整档不符即拒绝。Antigravity 保留 `truncated_fields`。若历史正文已不在当前源，`get_messages --revision N` 可读归档版本，逐字回查会返回 `EVIDENCE_CHANGED`。
- 配置和撤权账本按每次调用读取。`revoke` 可按来源、会话，或将两者合并限制。在项目作用域内执行时只影响该项目。禁止列表、定向读、搜索和证据回查泄露已撤权记录。撤权逻辑保留审计存储字节，恢复旧备份会合并撤权并保留更严格的范围。账本缺失、损坏或异常时服务拒绝提供档案内容。授权文件、运行目录、备份和进程启动参数由本机操作系统权限保护。

| 服务错误码 | 含义 |
| --- | --- |
| `INVALID_ARGUMENT`、`CONFIG_INVALID` | 参数或来源清单无效 |
| `ACCESS_DENIED`、`AMBIGUOUS`、`NOT_FOUND` | 无权或不存在的会话、重复会话未消歧、已授权会话内的节点无结果 |
| `STATE_INVALID`、`NOT_INITIALIZED`、`ALREADY_INITIALIZED` | 撤权或数据库代际状态异常、空目录尚未初始化、拒绝覆盖已有目录 |
| `SOURCE_UNAVAILABLE`、`SOURCE_FORMAT`、`SOURCE_CHANGED`、`EVIDENCE_CHANGED` | 源被占用、不可达、格式变化、指纹变化，或该版本无法逐字核验 |
| `BUSY`、`SCHEMA_UNSUPPORTED`、`DATABASE_ERROR` | 本地操作锁冲突、schema 版本不兼容、数据库无法读取或写入 |
| `BACKUP_INVALID`、`UNSAFE_PATH`、`IO_ERROR` | 备份格式或内容无效、路径不安全、文件系统操作失败 |
| `REFRESH_DISABLED` | stdio 进程启动参数未显式启用写入型刷新 |

## 提炼与驿站 CLI

版本 `0.1.0` 保留上面的读取、MCP 和运维契约。MCP 仍只暴露九项读取/受控刷新工具，不暴露模型实验、生成交接包或候选写入工具。`get_messages` 新增顶层 `last_eligible_main_seq`，是当前授权会话 head 中非空 human/assistant 的最大 `main_seq`（无消息为 `null`）；该字段只从已授权的同一范围计算，用于验证真实尾部。

以下命令沿用全局 `--data-root`、`--config`、可选 `--project`，成功后 stdout 一行 JSON。预览和回执仅写调用者显式指定的路径；`prepare` 接受位于工程 `_tmp` 下的普通新文件，不覆盖已有预览。

| 命令 | 参数 | 行为 |
| --- | --- | --- |
| `extract prepare` | `--selection 绝对路径 --output 绝对路径 [--usd 0.25] [--tokens 2500000]` | 从当前只读授权视图构造脱敏窗口，验证角色、范围和锚点，冻结预览 SHA-256、提示词、单窗与整批费用预测。 |
| `extract smoke --plan 绝对路径` | — | 仅执行标记 `smoke` 的 E01、E02。每请求先落盘预留额度；实际用量与预测均不能越过本批紧上限。 |
| `extract full --plan 绝对路径` | — | 仅在冒烟客观门禁通过后执行余下提炼窗，不自动重试失败请求。 |
| `extract status --plan 绝对路径` | — | 输出费用/未知费用和已处理窗口；不调用模型。 |
| `extract pending --plan 绝对路径` | — | 仅在全批已请求后执行一次。将已通过冻结合约及 VPE 双重证据门的候选经 stdin 交给隔离写入器；零模型。重入读已有回执，不重复落库。 |
| `handoff generate --plan 绝对路径 --id DSH-TO-AG\|AG-TO-DSH [--format json\|markdown\|both]` | — | 仅执行该方向已计账窗口，检查摘要和终态后写工程根对应交接对。无有效模型回执不能生成。 |
| `handoff verify --pack 绝对路径` | — | 零模型。重新验证本机作用域、真实尾部/原档摘要、逐字证据、时间单调和许可边界，返回 `verified` 及放行/拦截统计。 |
| `handoff show --pack 绝对路径` | — | 零模型。先 `verify`，再给当前授权和可运行的 `trace-evidence` argv。 |

`extract` 的窗口只选择 human/assistant 的正文；Dot 和宿主注入不可选。每个模型输入包含脱敏消息、原始位置标签和格式约束，不包含原档绝对路径。模型只可生成候选 JSON 或回执；确定性校验通过才允许进入输出。Project evidence 必须是独立声明、包含完整 `project_id`、不晚于正文证据，缺少声明时 `project_id` 和 `project_evidence` 同为 null。所有写成 Pending 前重新回查当前原文。

历史 `codex/gpt-6.2-sol` 429 与 DeepSeek 两次思考耗尽 HTTP 502 账本保留作对照。本轮固定直连路由 `deepseek/deepseek-flash`、`paddingLevel=none`、`reasoning_effort=none`：DSH 本地声明将关闭思考映射为 `none`，网关公开型号也列出 `off` 对应的 `none` 级别。必须校验回执 `X-Magpie-Provider=deepseek` 和固定型号，禁用默认思考或组内降级，不接受其他模型。微型探针使用 64 输出上限、固定 `{"ok":true}`，只有 HTTP 200、正文完整、无 reasoning token 且无格式问题才放行。正式请求输出上限为提炼 2500、交接 3500；不会自动启用 `response_format`，因为型号公开支持参数中未列它。

HTTP 429 拒绝可结算为无生成用量；上游 5xx 或截断即使没有最终正文也可能已计费，必须按网关逐请求回执补记，未拿到完整结算前保留预留并阻断。一般失败每窗最多两次、连续失败熔断；本轮因把 E01、E02 的 v1/v2/v3 三次提示迭代都作为独立预览发送，按严格“冒烟失败最多两次”口径，E02 的第三版发送属于执行偏差，已在报告披露；不据此继续发批。最新闭思考账本为 `_tmp/01b-rerun2-final-ledger.json`、`..v2-ledger.json`、`..v3-ledger.json`，探针 `_tmp/01b-rerun2-probe.json`；全部过程文件不进入发布清单。冒烟门禁还要求 E01 通过显式项目证据、E02 至少一个 `verified_procedure/verified` 经双重证据可入队，缺一不得运行全批。

该修订仅把 `explicit_project()` 的显式赋值对象补入“范围”：`项目(?:名称|代号|ID|标识|编号|范围)?` 后仍必须有 `是/为/:/：/=` 和完整项目 ID。裸名称、偶现和否定的项目声明仍拒绝，回归见 `tests/test_project_scope.py`。已保存的 v3 E01/E02 只做离线重验，E01 撤回误拒并保留一条合格 `constraint`；E02 的 VPE 等三条可入队。新预算 `$0.05 / 500,000 billed tokens` 的最终预览为 `_tmp/01b-final-tail2-preview.json`（当前真实 AG 终态 207），账本 `_tmp/01b-live-tail-ledger.json`；前一轮旧终态失败回执保留于 `_tmp/01b-live-ledger.json`。该轮写库六条候选，内部状态为 `candidate`（UI Pending），审计只有 `add`，无审批或晋升。交接终态除逐字证据外还要求整个原档 SHA-256 一致；来源增长时只能同授权重扫并以新的真实尾冻结，不能改旧摘要。AG→DSH 两次失败后熔断，因此没有该方向包或接管回执。

后续修订增加 E09 准入门禁：`decision/constraint` 的 `sender` 非 `human` 时，即使后续引文有 human，也不得进入 Pending；Node 写入器同步复验。已保存的 DeepSeek 九窗仅离线重验，原账本/原始响应不动；新正式库备份后重建，五条 Pending、五条 `add`，旧 E09 漏网条目剔除。新授权固定 google 直连 `google/models/gemini-4-neon`（目录名称 Gemini 4 Neon），最低 `reasoning_effort=low`、`response_format={"type":"json_object"}`；探针与正式窗均发送 JSON 模式。新批次预览 `_tmp/01b-gemini-v2-preview.json`、账本 `_tmp/01b-gemini-v2-ledger.json`；首次 AG 截断回执保留在 `_tmp/01b-gemini-ledger.json`。正式窗 `max_tokens=4096`、上限 `$0.15 / 1,000,000 billed tokens`。因 Gemini 的输出单价使五次全额预留超出授权，新批次准入门槛按探针校准的预期费用核算，结算后仍以实际费用硬封顶，未结算请求仍占全额最坏预留；不得用此口径超过 $0.15。对照只记录 E03/E08/E09，不写 Pending、不改旧 DeepSeek 九窗。

`handoff` 的两组生成文件位于工程根，包内 `read_scope` 只是引用范围，不会向其他来源授权。输出只含验证通过的声明与逐字证据，Markdown 逐项带来源标签、角色、时间和引文；不包含答案键。相对原档修改或当前会话继续增长时，旧包即失去当前终态资格。`show` 的具体回查命令由调用者本机参数生成，输出前重新读取本机授权。

## 发行边界与外部集成

当前对外版本为 `0.1.0`。服务版本只改变 `hanlin_service.__version__`，不改正式记忆库或既有模型账本。

CLI 管理入口仍为 `init/doctor/status/scan/rebuild-index/backup/restore/revoke`；九个 MCP 工具与参数见 `MCP-GUIDE.md`，除显式 `--allow-refresh` 的 `refresh_source` 外均为只读。退权后查询返回 `ACCESS_DENIED`，不能伪装成成功空数组。`backup/restore/revoke` 只对显式 `--data-root` 生效，不能改配置来源原档。

外部集成方通过真实 stdio MCP 读取授权记忆，通过真实 CLI `handoff show/verify` 核验交接，不创建第二套档案库或模型入口。批准记忆读取仅针对隔离持久化数据：同时要求项目在显式授权集合、`status=active`、`approval=Approved`、`approvedBy` 非空，并校验数据目录 `revocations.json` 的 SHA-256 封装后按 provider/session/project 过滤；Pending、未批准、未授权项目、已撤权项均不返回正文。账本/记忆畸形时拒绝注入而非返回空成功。

发行包 `dist/hanlin-service-0.1.0/` 与同目录 zip 由 `RELEASE-MANIFEST.json` 逐文件锁定；安装回执 `INSTALL-RECEIPT.json` 是独立运行时文件，不写入正式数据目录的档案判断。安装/升级/回滚/卸载只管理程序目录，保留用户来源、数据、配置及备份。

## 双保险防截断与召回/交接确定性去重契约

### 1. MCP 输出安全模式声明（兼容层 `_meta`）

`tools/list` 为全部 14 个工具提供 `_meta["alma/outputSafetyMode"]`（兼容 MCP `2024-11-05` 至 `2025-11-25`）：

- `"exact"`（9 个，严禁宿主摘要改写）：`trace_evidence`、`get_messages`、`get_conversation`、`get_memory`、`get_service_health`、`get_scan_status`、`list_sources`、`propose_memory`、`refresh_source`
- `"compact"`（5 个，紧凑列表/总览）：`search_messages`、`search_memories`、`list_conversations`、`list_memories`、`get_project_handoff`

### 2. 原文通道自保分片与续读游标（自保层）

不依赖外部宿主解析私有 `_meta`，服务端对返回原文正文的通道（`get_messages`、`trace_evidence`、`get_memory`）执行字符与 UTF-8 字节双上界护栏（默认单条 `12000` 字符 / `24000` 字节；`get_messages` 默认单页聚合 `20000` 字符 / `36000` 正文字节 / `44000` JSON 字节）：

- 新增可选参数（默认不传保持向后兼容）：
  - `content_offset`（非负整数，默认 `0`）：单条原文的 0-based 字符起始偏移；超出总长度时返回 `INVALID_ARGUMENT`。
  - `content_limit`（`1..24000`，默认 `12000`）：单条单次返回的最大字符数（同时受 UTF-8 字节帽约束，绝不截断多字节字符）。
  - `max_response_chars`（仅 `get_messages`，`256..48000`，默认 `20000`）：单页响应正文总字符预算。
- 返回契约字段：
  - `truncated`（`bool`）：当单条原文超出安全阈值或 `get_messages` 单页因预算提前分页时显式为 `true`，完整返回或读完最后一片时为 `false`。
  - `content_sha256`（`string | null`）：**完整原文**的 UTF-8 SHA-256 十六进制摘要（客户端按分片续读拼接后可直接校验逐字一致性）。
  - 单条触发分片或 `content_offset > 0` 时，在顶层及对应消息对象上返回：`content_offset`、`content_returned_chars`、`content_total_chars`、`next_content_offset`（未到末尾时为下一片起始字符偏移，末尾为 `null`）。
  - `get_messages` 顶层另返回 `returned`（本页实际条数）；触发页预算边界分页或单条分片且后有更多消息时返回 `next_offset`；触发截断时提供结构化 `continuation` 对象：
    - 消息边界分页：`{"mode":"message_page","offset":<next_offset>,"limit":<limit>}`
    - 单条正文续读：`{"mode":"content_chunk","node_key":<node_key>,"offset":<offset>,"limit":1,"content_offset":<next_content_offset>,"content_limit":<effective_limit>,"next_message_offset":<可选>}`
  - `trace_evidence` 与 `get_memory` 触发截断时顶层提供 `continuation: {"content_offset":<next_content_offset>,"content_limit":<content_limit>}`。`trace_evidence` 的 `original_text_verified` 始终针对完整原档逐字核验后再做输出分片。

### 3. 召回与交接组装期确定性去重（零 LLM）

`list_memories`、`search_memories` 与 `get_project_handoff` 在完成授权与撤权过滤后、组装输出前执行零 LLM 文本指纹去重（Unicode NFKC + 大小写折叠 + 标点/空白规范化 + CJK 邻接空格折叠后取 SHA-256，保留数字分段边界）：

- 优先级保留规则：按层级优先级（`M4 > M3 > M2 > M1 > M0`）→ `locked` → 较新 `updatedAt` → `id` 保留胜出条目；`search_memories` 同时保留组内最高 `match_score`。
- 显式统计与来源保留：
  - `list_memories` / `search_memories` 顶层返回 `deduped_count`（`total` 为去重后条数）；有合并的胜出条目附带 `deduped_ids` 与 `merged_sources`（每条含 `memory_id`、`logical_id`、`project_id`、`layer`、`kind`、`session_id`、`source`、`evidence_hint`、`updated_at`）。
  - `get_project_handoff` 顶层返回 `deduped_count` 与 `dedup_breakdown`（`memories` / `archive_sessions` / `cross_project_items`）；各项目对象返回项目级 `deduped_count`，并在 `decisions` / `active_tasks` 与项目级 `merged_sources` 中保留被合并条目的 `deduped_ids`、`merged_anchors` 与 `merged_sources`；归档会话去重时在 `merged_sessions` 保留所有被合并会话定位；Markdown 交接块合并重复项锚点，绝不静默丢弃来源证据引用。
