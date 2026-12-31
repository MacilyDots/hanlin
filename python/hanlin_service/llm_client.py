"""Zero-dependency optional OpenAI-compatible summarizer for standalone Hanlin.

Reads non-secret gateway preferences saved by `onboarding` (`onboarding-state.json`)
or explicit CLI arguments (Magpie, Ollama, or any OpenAI-compatible endpoint).
Never reads third-party credential files and never stores plaintext API keys;
API keys are read solely from a user-designated environment variable.
Generated lessons are enqueued strictly into the isolated Pending proposal queue.
"""

from __future__ import annotations

import http.client
import json
import os
from pathlib import Path
import ssl
from typing import Callable
from urllib.parse import urlparse

from .memory import MAX_CONTENT_CHARS, MAX_TITLE_CHARS, layer_allows_kind
from .service import Service, ServiceError
from .vault import require


DEFAULT_TIMEOUT_SECONDS = 60
SUMMARY_PROMPT = (
    "你是一个严谨的技术记忆提炼器。请从下面这段对话中提取 0 到 3 条值得长期复用的工程事实、决策或规范。\n"
    "严格只输出 JSON 对象：{\"items\": [{\"layer\": \"M1|M2|M4\", \"kind\": \"Fact|Hypothesis|Decision|Verdict|Rule\", "
    "\"title\": \"简短标题\", \"content\": \"具体结论\", \"rationale\": \"为什么值得记住\"}]}\n"
    "约束：M4 仅用 Rule，M1/M2 不用 Rule；没有值得记住的内容时返回 {\"items\": []}。"
)


def _load_onboarding_state(data_root: Path) -> dict:
    path = Path(data_root) / "onboarding-state.json"
    if not path.is_file() or path.is_symlink():
        return {}
    try:
        data = json.loads(path.read_bytes().decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def resolve_gateway_settings(
    data_root: Path,
    *,
    base_url: str | None = None,
    model: str | None = None,
    api_key_env: str | None = None,
    env: dict[str, str] | None = None,
) -> dict:
    """Resolve endpoint, model name, and optional env-var API key without persisting secrets."""
    environ = env if env is not None else dict(os.environ)
    state = _load_onboarding_state(data_root)
    setup = state.get("model_setup") if isinstance(state.get("model_setup"), dict) else {}
    gw = setup.get("gateway") if isinstance(setup.get("gateway"), dict) else {}

    resolved_url = (base_url or gw.get("base_url") or environ.get("OPENAI_BASE_URL") or "").strip().rstrip("/")
    require(bool(resolved_url), "MODEL_NOT_CONFIGURED", "未配置本地网关或自定义 API；可先使用零模型功能，或传入 --base-url")

    kind = gw.get("kind") if not base_url else "custom"
    key_env = api_key_env or gw.get("api_key_env") or ("OPENAI_API_KEY" if kind in ("openai_compatible", "openai_compatible_env") else None)
    api_key = environ.get(key_env) if key_env else None
    if key_env and not api_key and kind not in ("magpie", "ollama"):
        raise ServiceError("MODEL_API_KEY_MISSING", f"环境变量 {key_env} 未设置，无法调用自定义 API")

    resolved_model = (model or gw.get("default_model") or environ.get("HANLIN_SUMMARY_MODEL") or "").strip() or None
    return {
        "kind": kind or "openai_compatible",
        "base_url": resolved_url,
        "model": resolved_model,
        "api_key_env": key_env,
        "api_key": api_key,
    }


def _http_json(
    url: str,
    *,
    method: str = "GET",
    payload: dict | None = None,
    headers: dict[str, str] | None = None,
    timeout: int = DEFAULT_TIMEOUT_SECONDS,
) -> dict:
    parsed = urlparse(url)
    require(parsed.scheme in ("http", "https") and bool(parsed.hostname), "INVALID_ARGUMENT", f"无效的 API URL：{url}")
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"

    conn = None
    try:
        if parsed.scheme == "https":
            conn = http.client.HTTPSConnection(parsed.hostname, port, timeout=timeout, context=ssl.create_default_context())
        else:
            conn = http.client.HTTPConnection(parsed.hostname, port, timeout=timeout)
        req_headers = {"User-Agent": "hanlin-service/0.2", "Content-Type": "application/json"}
        if headers:
            req_headers.update(headers)
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
        conn.request(method, path, body=body, headers=req_headers)
        resp = conn.getresponse()
        raw = resp.read(2_000_000)
        if not (200 <= resp.status < 300):
            raise ServiceError("GATEWAY_ERROR", f"网关返回 HTTP {resp.status}")
        return json.loads(raw.decode("utf-8"))
    except ServiceError:
        raise
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        raise ServiceError("GATEWAY_UNAVAILABLE", f"调用模型网关失败：{exc}") from exc
    finally:
        if conn is not None:
            try:
                conn.close()
            except OSError:
                pass


def _pick_model(settings: dict, request_fn: Callable = _http_json) -> str:
    if settings.get("model"):
        return settings["model"]
    base = settings["base_url"]
    headers = {"Authorization": f"Bearer {settings['api_key']}"} if settings.get("api_key") else {}
    if settings.get("kind") == "ollama":
        data = request_fn(f"{base}/api/tags", method="GET", headers=headers, timeout=10)
        models = data.get("models") if isinstance(data, dict) else []
        if models and isinstance(models[0], dict) and models[0].get("name"):
            return str(models[0]["name"])
    else:
        url = f"{base}/models" if base.endswith("/v1") else f"{base}/v1/models"
        data = request_fn(url, method="GET", headers=headers, timeout=10)
        models = data.get("data") if isinstance(data, dict) else []
        if models and isinstance(models[0], dict) and models[0].get("id"):
            return str(models[0]["id"])
    raise ServiceError("MODEL_UNAVAILABLE", "未能从网关自动发现可用模型，请显式传入 --model")


def _chat_completion(settings: dict, model: str, transcript: str, request_fn: Callable = _http_json) -> list[dict]:
    base = settings["base_url"]
    headers = {"Authorization": f"Bearer {settings['api_key']}"} if settings.get("api_key") else {}
    if settings.get("kind") == "ollama":
        data = request_fn(
            f"{base}/api/chat",
            method="POST",
            payload={
                "model": model,
                "stream": False,
                "format": "json",
                "messages": [
                    {"role": "system", "content": SUMMARY_PROMPT},
                    {"role": "user", "content": transcript},
                ],
            },
            headers=headers,
        )
        content = ((data.get("message") or {}).get("content") or "") if isinstance(data, dict) else ""
    else:
        url = f"{base}/chat/completions" if base.endswith("/v1") else f"{base}/v1/chat/completions"
        data = request_fn(
            url,
            method="POST",
            payload={
                "model": model,
                "temperature": 0,
                "response_format": {"type": "json_object"},
                "messages": [
                    {"role": "system", "content": SUMMARY_PROMPT},
                    {"role": "user", "content": transcript},
                ],
            },
            headers=headers,
        )
        choices = data.get("choices") if isinstance(data, dict) else []
        content = ((choices[0].get("message") or {}).get("content") or "") if choices else ""
    raw_content = content.strip()
    if raw_content.startswith("```"):
        lines = raw_content.splitlines()
        if lines and lines[0].startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        raw_content = "\n".join(lines).strip()
    try:
        parsed = json.loads(raw_content)
    except ValueError as exc:
        raise ServiceError("MODEL_RESPONSE_INVALID", "模型未返回合法 JSON") from exc
    items = parsed.get("items") if isinstance(parsed, dict) else None
    require(isinstance(items, list), "MODEL_RESPONSE_INVALID", "模型 JSON 缺少 items 数组")
    return items


def summarize_recent_conversations(
    service: Service,
    *,
    project_id: str,
    limit: int = 5,
    base_url: str | None = None,
    model: str | None = None,
    api_key_env: str | None = None,
    dry_run: bool = False,
    env: dict[str, str] | None = None,
    request_fn: Callable = _http_json,
) -> dict:
    """Summarize recent indexed conversations and enqueue candidates into Pending proposals."""
    convs = service.call("list_conversations", {"limit": limit, "sort": "recent"}).get("items") or []
    if dry_run:
        return {
            "ok": True,
            "dry_run": True,
            "project_id": project_id,
            "conversations_planned": len(convs),
            "conversations": [
                {"provider": c.get("provider"), "conversation_id": c.get("conversation_id"), "title": c.get("title")}
                for c in convs
            ],
        }

    settings = resolve_gateway_settings(
        service.vault.root,
        base_url=base_url,
        model=model,
        api_key_env=api_key_env,
        env=env,
    )
    resolved_model = _pick_model(settings, request_fn=request_fn)

    proposed = 0
    duplicates = 0
    skipped = 0
    errors: list[dict] = []

    for conv in convs:
        provider = conv.get("provider")
        cid = conv.get("conversation_id")
        sid = conv.get("source_id")
        if not provider or provider == "dot" or not cid:
            skipped += 1
            continue
        msgs_res = service.call("get_messages", {"provider": provider, "source_id": sid, "conversation_id": cid, "limit": 24})
        msgs = msgs_res.get("items") or []
        lines = []
        anchor_node = None
        for m in msgs:
            role = m.get("role")
            text = str(m.get("content") or "").strip()
            if role not in ("human", "assistant") or not text:
                continue
            if anchor_node is None and m.get("node_key"):
                anchor_node = m.get("node_key")
            lines.append(f"[{role}] {text[:800]}")
        transcript = "\n".join(lines)[:12000]
        if not transcript:
            skipped += 1
            continue
        try:
            items = _chat_completion(settings, resolved_model, transcript, request_fn=request_fn)
        except ServiceError as exc:
            errors.append({"provider": provider, "conversation_id": cid, "error": exc.code, "message": exc.message})
            continue
        for item in items[:3]:
            if not isinstance(item, dict):
                continue
            layer = str(item.get("layer") or "M1")
            kind = str(item.get("kind") or "Fact")
            if not layer_allows_kind(layer, kind):
                layer, kind = ("M4", "Rule") if kind == "Rule" else ("M1", "Fact")
            title = str(item.get("title") or "").strip()[:MAX_TITLE_CHARS]
            content = str(item.get("content") or "").strip()[:MAX_CONTENT_CHARS]
            if not title or not content:
                continue
            rationale = str(item.get("rationale") or f"由 {resolved_model} 从 {provider} 对话提炼").strip()[:500]
            args = {
                "project_id": project_id,
                "layer": layer,
                "kind": kind,
                "title": title,
                "content": content,
                "rationale": rationale,
                "agent_name": f"summarize:{resolved_model}"[:64],
                "source_provider": provider,
                "conversation_id": cid,
            }
            if sid:
                args["source_id"] = sid
            if anchor_node:
                args["node_key"] = anchor_node
            resp = service.call("propose_memory", args)
            if resp.get("duplicate"):
                duplicates += 1
            else:
                proposed += 1

    return {
        "ok": len(errors) == 0,
        "dry_run": False,
        "project_id": project_id,
        "gateway_kind": settings["kind"],
        "base_url": settings["base_url"],
        "model": resolved_model,
        "conversations_scanned": len(convs),
        "proposed_pending": proposed,
        "duplicates": duplicates,
        "skipped": skipped,
        "errors": errors,
    }
