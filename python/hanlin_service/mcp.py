"""The local MCP stdio transport and shared tool argument definitions."""

import json
from typing import BinaryIO, TextIO

from . import __version__
from .service import Service, ServiceError


PROTOCOL_VERSIONS = ("2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25")
ARGUMENT_SCHEMAS = {
    "provider": {"type": "string", "minLength": 1},
    "source_id": {"type": "string", "minLength": 1},
    "conversation_id": {"type": "string", "minLength": 1},
    "node_key": {"type": "string", "minLength": 1},
    "query": {"type": "string", "minLength": 1, "maxLength": 500},
    "revision": {"type": "integer", "minimum": 1},
    "offset": {"type": "integer", "minimum": 0},
    "limit": {"type": "integer", "minimum": 1, "maximum": 500},
    "sort": {"type": "string", "enum": ["id", "recent"]},
    "start": {"type": "integer", "minimum": 1},
    "end": {"type": "integer", "minimum": 1},
    "track": {"type": "string", "enum": ["all", "main"]},
    "project_id": {"type": "string", "minLength": 1, "maxLength": 128},
    "layer": {"type": "string", "enum": ["M0", "M1", "M2", "M3", "M4"]},
    "kind": {"type": "string", "enum": ["Claim", "Fact", "Hypothesis", "Decision", "Verdict", "Rule"]},
    "memory_id": {"type": "string", "minLength": 1, "maxLength": 128},
    "title": {"type": "string", "minLength": 1, "maxLength": 160},
    "content": {"type": "string", "minLength": 1, "maxLength": 2000},
    "rationale": {"type": "string", "minLength": 0, "maxLength": 500},
    "source_provider": {"type": "string", "minLength": 1, "maxLength": 64},
    "agent_name": {"type": "string", "minLength": 1, "maxLength": 64},
    "hanlinSeedRefs": {
        "type": "array",
        "maxItems": 64,
        "items": {"type": "string", "minLength": 1, "maxLength": 128},
    },
    "recent_limit": {"type": "integer", "minimum": 1, "maximum": 10},
    "include_markdown": {"type": "boolean"},
    "include_preview": {"type": "boolean"},
    "content_offset": {"type": "integer", "minimum": 0},
    "content_limit": {"type": "integer", "minimum": 1, "maximum": 24000},
    "max_response_chars": {"type": "integer", "minimum": 256, "maximum": 48000},
}
NON_READONLY_TOOLS = {"refresh_source", "propose_memory"}
WANGCHAO_PROTOCOL_VERSION = "v1"
WANGCHAO_DOMAINS = ("hanlin",)
MCP_PROFILES = {
    "full": None,
    "hanlin-only": None,
    "hanlin-compact": frozenset(
        (
            "get_project_handoff",
            "search_memories",
            "list_memories",
            "get_memory",
            "search_messages",
            "trace_evidence",
            "propose_memory",
            "get_service_health",
        )
    ),
    "hanlin-readonly": frozenset(
        (
            "list_sources",
            "list_conversations",
            "get_conversation",
            "get_messages",
            "search_messages",
            "trace_evidence",
            "list_memories",
            "search_memories",
            "get_memory",
            "get_scan_status",
            "get_service_health",
            "get_project_handoff",
        )
    ),
}
OUTPUT_SAFETY_MODES = {
    "trace_evidence": "exact",
    "get_messages": "exact",
    "get_conversation": "exact",
    "get_memory": "exact",
    "get_service_health": "exact",
    "get_scan_status": "exact",
    "list_sources": "exact",
    "propose_memory": "exact",
    "refresh_source": "exact",
    "search_messages": "compact",
    "search_memories": "compact",
    "list_conversations": "compact",
    "list_memories": "compact",
    "get_project_handoff": "compact",
}
TOOL_SPECS = {
    "list_sources": ("列出可见来源", (), ("provider",)),
    "list_conversations": (
        "列出可见会话（支持 sort='id' 按标识升序或 sort='recent' 按最近活跃倒序并附带末消息统计）",
        (),
        ("provider", "source_id", "offset", "limit", "sort"),
    ),
    "get_conversation": ("读取会话信息", ("provider", "conversation_id"), ("source_id",)),
    "get_messages": (
        "读取会话消息（超长正文或整页超出安全上界时返回有界逐字片段、truncated、content_sha256 与续读游标）",
        ("provider", "conversation_id"),
        (
            "source_id",
            "start",
            "end",
            "track",
            "revision",
            "offset",
            "limit",
            "content_offset",
            "content_limit",
            "max_response_chars",
        ),
    ),
    "search_messages": (
        "在可见消息中搜索（可选 include_preview=true 返回脱敏短摘录与会话标题并按会话去重）",
        ("query",),
        ("provider", "source_id", "conversation_id", "offset", "limit", "include_preview"),
    ),
    "trace_evidence": (
        "回查消息证据（超长原文返回有界逐字片段、truncated、完整 content_sha256 与续读分片参数）",
        ("provider", "conversation_id", "node_key"),
        ("source_id", "revision", "content_offset", "content_limit"),
    ),
    "list_memories": (
        "列出授权范围内的已批准长期记忆（组装期确定性去重并返回 deduped_count）",
        (),
        ("project_id", "layer", "kind", "offset", "limit"),
    ),
    "search_memories": (
        "按关键词检索已批准长期记忆（组装期确定性去重并返回 deduped_count）",
        ("query",),
        ("project_id", "layer", "kind", "offset", "limit"),
    ),
    "get_memory": (
        "读取单条已批准长期记忆详情与来源引用（超长正文支持分片续读）",
        ("memory_id",),
        ("content_offset", "content_limit"),
    ),
    "propose_memory": (
        "提交待审候选记忆到隔离队列（不自动生效，需人工在翰林院审核批准）",
        ("project_id", "layer", "kind", "title", "content"),
        ("rationale", "source_provider", "source_id", "conversation_id", "node_key", "agent_name", "hanlinSeedRefs"),
    ),
    "refresh_source": ("刷新指定来源，需在启动时允许", ("provider", "source_id"), ()),
    "get_scan_status": ("读取采集状态", (), ("provider", "source_id")),
    "get_service_health": ("读取服务健康状态", (), ()),
    "get_project_handoff": (
        "读取跨端项目现状、本机动态活跃端列表与通用紧凑交接块（纯只读、零模型调用）",
        (),
        ("project_id", "recent_limit", "include_markdown"),
    ),
}


def json_text(value: object, *, ensure_ascii: bool = True) -> str:
    return json.dumps(value, ensure_ascii=ensure_ascii, allow_nan=False, separators=(",", ":"))


def service_error(code: str, message: str) -> dict:
    return {"error": {"code": code, "message": message}}


def _rpc_error(request_id: int | str | None, code: int, message: str) -> dict:
    return {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}}


def _tool_result(value: object, *, failed: bool = False) -> dict:
    return {"content": [{"type": "text", "text": json_text(value, ensure_ascii=False)}], "isError": failed}


def _profile_allows(profile: str, name: str) -> bool:
    allowed = MCP_PROFILES.get(profile)
    return allowed is None or name in allowed


def _list_tools(read_only: bool, allow_propose: bool = False, profile: str = "full") -> list[dict]:
    effective_read_only = read_only or profile == "hanlin-readonly"
    return [
        {
            "name": name,
            "description": description,
            "inputSchema": {
                "type": "object",
                "properties": {key: ARGUMENT_SCHEMAS[key] for key in (*required, *optional)},
                "required": list(required),
                "additionalProperties": False,
            },
            "annotations": {"readOnlyHint": name not in NON_READONLY_TOOLS},
            "_meta": {
                "alma/outputSafetyMode": OUTPUT_SAFETY_MODES[name],
                "wangchao/outputSafetyMode": OUTPUT_SAFETY_MODES[name],
            },
        }
        for name, (description, required, optional) in TOOL_SPECS.items()
        if _profile_allows(profile, name)
        and (not effective_read_only or name != "refresh_source")
        and (not effective_read_only or (allow_propose and profile != "hanlin-readonly") or name != "propose_memory")
    ]


def valid_argument(key: str, value: object) -> bool:
    schema = ARGUMENT_SCHEMAS[key]
    if schema["type"] == "boolean":
        return type(value) is bool
    if schema["type"] == "integer":
        return type(value) is int and schema["minimum"] <= value <= schema.get("maximum", value)
    if schema["type"] == "array":
        if not isinstance(value, list) or len(value) > schema.get("maxItems", len(value)):
            return False
        item_schema = schema.get("items", {})
        return all(
            isinstance(item, str)
            and item_schema.get("minLength", 0) <= len(item) <= item_schema.get("maxLength", len(item))
            and "\0" not in item
            for item in value
        )
    if "enum" in schema:
        return value in schema["enum"]
    return isinstance(value, str) and schema["minLength"] <= len(value) <= schema.get("maxLength", len(value))


class _Session:
    def __init__(
        self,
        service: Service,
        allow_refresh: bool,
        read_only: bool,
        allow_propose: bool = False,
        profile: str = "full",
    ) -> None:
        if profile not in MCP_PROFILES:
            raise ValueError(f"Unknown MCP profile: {profile}")
        self.service = service
        self.profile = profile
        self.read_only = read_only or profile == "hanlin-readonly"
        self.allow_refresh = allow_refresh and not self.read_only
        self.allow_propose = allow_propose and profile != "hanlin-readonly"
        self.protocol_version: str | None = None
        self.ready = False

    def dispatch(self, request: object) -> dict | None:
        if not isinstance(request, dict):
            return _rpc_error(None, -32600, "Invalid Request")
        request_id = request.get("id")
        method = request.get("method")
        notification = "id" not in request
        if not notification and type(request_id) not in (int, str):
            return _rpc_error(None, -32600, "Invalid Request")
        if request.get("jsonrpc") != "2.0" or not isinstance(method, str):
            return _rpc_error(request_id, -32600, "Invalid Request")
        params = request.get("params", {})
        if notification:
            if (
                method == "notifications/initialized"
                and self.protocol_version
                and isinstance(params, dict)
            ):
                self.ready = True
            return None
        if not isinstance(params, dict):
            return _rpc_error(request_id, -32602, "Invalid params")

        if method == "initialize":
            if self.protocol_version:
                return _rpc_error(request_id, -32600, "Already initialized")
            version = params.get("protocolVersion")
            client = params.get("clientInfo")
            if (
                not isinstance(version, str)
                or not isinstance(params.get("capabilities"), dict)
                or not isinstance(client, dict)
                or not all(isinstance(client.get(key), str) for key in ("name", "version"))
            ):
                return _rpc_error(request_id, -32602, "Invalid initialize params")
            self.protocol_version = version if version in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[-1]
            result = {
                "protocolVersion": self.protocol_version,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": "hanlin-service", "version": __version__},
                "_meta": {
                    "wangchao/protocol": WANGCHAO_PROTOCOL_VERSION,
                    "wangchao/domains": list(WANGCHAO_DOMAINS),
                    "wangchao/profile": self.profile,
                },
            }
        elif method == "ping":
            result = {}
        elif method in ("tools/list", "tools/call"):
            if not self.ready:
                return _rpc_error(request_id, -32000, "Server not initialized")
            if method == "tools/list":
                result = {"tools": _list_tools(self.read_only, self.allow_propose, self.profile)}
            else:
                return self._call(request_id, params)
        else:
            return _rpc_error(request_id, -32601, "Method not found")
        return {"jsonrpc": "2.0", "id": request_id, "result": result}

    def _call(self, request_id: int | str, params: dict) -> dict:
        name = params.get("name")
        if not isinstance(name, str) or name not in TOOL_SPECS:
            return _rpc_error(request_id, -32602, "Unknown tool")
        arguments = params.get("arguments", {})
        _, required, optional = TOOL_SPECS[name]
        allowed = (*required, *optional)
        if (
            not isinstance(arguments, dict)
            or any(key not in arguments for key in required)
            or any(key not in allowed or not valid_argument(key, value) for key, value in arguments.items())
        ):
            return _rpc_error(request_id, -32602, "Invalid tool arguments")

        if not _profile_allows(self.profile, name):
            result = _tool_result(
                service_error(
                    "TOOL_DISABLED_BY_PROFILE",
                    f"Tool '{name}' is not enabled in MCP profile '{self.profile}'.",
                ),
                failed=True,
            )
        elif name == "refresh_source" and not self.allow_refresh:
            result = _tool_result(
                service_error("REFRESH_DISABLED", "Start MCP with --allow-refresh to refresh sources."),
                failed=True,
            )
        elif name == "propose_memory" and not self.allow_propose:
            result = _tool_result(
                service_error("PROPOSE_DISABLED", "Start MCP with --allow-propose to submit memory proposals."),
                failed=True,
            )
        else:
            try:
                result = _tool_result(self.service.call(name, arguments))
            except ServiceError as exc:
                result = _tool_result(service_error(exc.code, exc.message), failed=True)
            except Exception:
                return _rpc_error(request_id, -32603, "Internal error")
        return {"jsonrpc": "2.0", "id": request_id, "result": result}


def _invalid_constant(value: str) -> None:
    raise ValueError(f"Invalid JSON constant: {value}")


def serve_stdio(
    service: Service,
    stdin: BinaryIO,
    stdout: TextIO,
    *,
    allow_refresh: bool = False,
    read_only: bool = False,
    allow_propose: bool = False,
    profile: str = "full",
) -> None:
    session = _Session(service, allow_refresh and not read_only, read_only, allow_propose, profile=profile)
    for line in stdin:
        if not line.strip():
            continue
        try:
            request = json.loads(line.decode("utf-8"), parse_constant=_invalid_constant)
        except (ValueError, RecursionError):
            response = _rpc_error(None, -32700, "Parse error")
        else:
            if isinstance(request, list) and request and session.protocol_version == "2025-03-26":
                response = [item for message in request if (item := session.dispatch(message)) is not None]
            else:
                response = session.dispatch(request)
        if response:
            stdout.write(json_text(response) + "\n")
            stdout.flush()
