"""First-run zero-model-first onboarding for standalone Hanlin (Wangchao Protocol v1 MCP).

Flow:
1. Auto-discover local agents and candidate workspaces (read-only), ask user to confirm
   inclusion, write fail-closed config.json, initialize data root, and run initial scan
   (zero model calls, immediate FTS5 search + evidence tracing + MCP).
2. Auto-detect existing local memory plugins/files (CLAUDE.md, MEMORY.md, .cursorrules,
   Mnemon, etc.), ask user whether to import, deterministically classify into Hanlin
   (layer, kind), perform best-effort FTS5 traceability against indexed conversations,
   and enqueue strictly into the isolated Pending proposal queue.
3. Probe local model gateways (Magpie, Ollama, OPENAI_BASE_URL) without ever reading
   third-party credential files; if absent, offer OpenAI-compatible API setup (via env
   var name, never plaintext keys) or zero-model-first skip.
4. Print ready-to-paste unified Wangchao Protocol v1 MCP configuration.
"""

from __future__ import annotations

from contextlib import closing
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import sys
from typing import Callable, TextIO
from urllib.parse import urlparse

from .adapters import _claude_code, _cursor
from .adapters._codex import _FILENAME_RE as _CODEX_FILENAME_RE
from .adapters._common import jsonl_events
from .memory import MAX_CONTENT_CHARS, MAX_TITLE_CHARS, MEMORY_VERSION, layer_allows_kind
from .service import Service, ServiceError
from .vault import IDENTIFIER, atomic_json, now


DEFAULT_PROJECT_ID = "default-project"
LOCALHOST = "127.0.0.1"
DEFAULT_MAGPIE_PORT = 3425
DEFAULT_OLLAMA_PORT = 11434

_SENSITIVE_DIR_RE = re.compile(
    r"^(?:\.env(?:\..*)?|\.credentials(?:\..*)?|credentials(?:\..*)?|\.ssh|\.gnupg|\.aws|node_modules|\.git)$",
    re.IGNORECASE,
)
_RULE_HINTS = (
    "禁止", "严禁", "必须", "不得", "红线", "铁律", "绝不", "约束", "规范", "规则",
    "must", "never", "always", "forbidden", "do not", "don't", "rule", "constraint", "policy",
)
_DECISION_HINTS = (
    "决定", "采用", "选用", "架构", "方案", "协议", "切换", "迁移", "定稿",
    "decision", "decided", "chosen", "architecture", "protocol", "migrate", "adopt",
)
_VERDICT_HINTS = (
    "结论", "判定", "验收", "裁决", "复核", "通过", "驳回",
    "verdict", "conclusion", "approved", "rejected", "audit",
)
_HYPOTHESIS_HINTS = (
    "假设", "猜想", "可能", "怀疑", "待验证", "待确认",
    "hypothesis", "maybe", "suspected", "tbd", "to verify",
)
_TOKEN_RE = re.compile(r"[A-Za-z0-9_.-]{3,}|[\u4e00-\u9fff]{2,8}")
_STOPWORDS = frozenset((
    "the", "and", "for", "with", "that", "this", "from", "have", "not", "are", "was", "will",
    "使用", "需要", "可以", "应该", "我们", "进行", "一个", "这个", "那个", "如果", "以及", "已经",
))


def _is_safe_workspace(path: Path) -> bool:
    try:
        if not path.is_absolute() or path.parent == path:
            return False
        if any(_SENSITIVE_DIR_RE.match(part) for part in path.parts):
            return False
        if path.is_symlink():
            return False
        return path.is_dir()
    except OSError:
        return False


def _file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as stream:
        while True:
            chunk = stream.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _extract_codex_workspaces(sessions_root: Path, max_files: int = 80) -> tuple[int, list[str]]:
    if not sessions_root.is_dir():
        return 0, []
    workspaces: list[str] = []
    seen: set[str] = set()
    try:
        candidates = [
            p for p in sessions_root.rglob("*.jsonl*")
            if p.is_file() and _CODEX_FILENAME_RE.match(p.name)
        ]
        files = sorted(candidates, key=lambda p: p.stat().st_mtime, reverse=True)
    except OSError:
        return 0, []
    for path in files[:max_files]:
        try:
            with closing(jsonl_events(path)) as events:
                for idx, (_, obj) in enumerate(events):
                    if idx >= 5:
                        break
                    payload = obj.get("payload") if isinstance(obj, dict) else None
                    cwd = payload.get("cwd") if isinstance(payload, dict) else None
                    if isinstance(cwd, str) and cwd.strip():
                        clean_cwd = cwd.strip()
                        if clean_cwd.startswith("\\\\?\\"):
                            clean_cwd = clean_cwd[4:]
                        ws = Path(clean_cwd)
                        if _is_safe_workspace(ws):
                            key = str(ws).lower()
                            if key not in seen:
                                seen.add(key)
                                workspaces.append(str(ws))
                        break
        except (OSError, ValueError, TypeError, ServiceError):
            continue
    return len(files), workspaces


def discover_local_agents(
    *,
    home: Path | None = None,
    env: dict[str, str] | None = None,
    extra_roots: dict[str, Path] | None = None,
    chatgpt_export: Path | None = None,
) -> list[dict]:
    """Read-only probe of standard local AI agent directories."""
    user_home = Path(home) if home is not None else Path.home()
    environ = env if env is not None else dict(os.environ)
    overrides = extra_roots or {}
    found: list[dict] = []

    # 1. Codex
    codex_root = overrides.get("codex") or (user_home / ".codex" / "sessions")
    if codex_root.is_dir():
        count, workspaces = _extract_codex_workspaces(codex_root)
        if count > 0:
            found.append({
                "provider": "codex",
                "display_name": "OpenAI Codex CLI",
                "supported_adapter": True,
                "root": str(codex_root.resolve()),
                "session_count": count,
                "workspaces": workspaces,
            })

    # 2. DSH
    dsh_candidates = [overrides["dsh"]] if "dsh" in overrides else [
        Path(environ["APPDATA"]) / "dsh" / "sessions" if environ.get("APPDATA") else user_home / ".dsh" / "sessions",
        Path(environ["LOCALAPPDATA"]) / "dsh" / "sessions" if environ.get("LOCALAPPDATA") else user_home / ".dsh" / "sessions",
        user_home / ".dsh" / "sessions",
    ]
    seen_dsh: set[str] = set()
    for dsh_root in dsh_candidates:
        key = str(dsh_root).lower()
        if key in seen_dsh or not dsh_root.is_dir():
            continue
        seen_dsh.add(key)
        try:
            sessions: list[Path] = []
            for entry in dsh_root.iterdir():
                if not entry.is_dir():
                    continue
                if (entry / "session.v4.jsonl.zstd").is_file() or (entry / "session.v4.jsonl").is_file():
                    sessions.append(entry)
                    continue
                # Standard DSH v4 layout: <sessions_root>/<--encoded-workspace-->/<session-id>/session.v4.jsonl(.zstd)
                if entry.name.startswith("--") and entry.name.endswith("--"):
                    try:
                        for sub in entry.iterdir():
                            if sub.is_dir() and (
                                (sub / "session.v4.jsonl.zstd").is_file() or (sub / "session.v4.jsonl").is_file()
                            ):
                                sessions.append(sub)
                    except OSError:
                        continue
        except OSError:
            sessions = []
        if sessions:
            found.append({
                "provider": "dsh",
                "display_name": "DSH",
                "supported_adapter": True,
                "root": str(dsh_root.resolve()),
                "session_count": len(sessions),
                "workspaces": [],
            })

    # 3. Antigravity
    ag_conv = overrides.get("antigravity_conversations") or (user_home / ".gemini" / "antigravity" / "conversations")
    ag_brain = overrides.get("antigravity_brain") or (user_home / ".gemini" / "antigravity" / "brain")
    if ag_conv.is_dir() or ag_brain.is_dir():
        count = 0
        if ag_brain.is_dir():
            try:
                count = sum(1 for p in ag_brain.iterdir() if p.is_dir())
            except OSError:
                count = 0
        if count > 0 or ag_conv.is_dir():
            found.append({
                "provider": "antigravity",
                "display_name": "Antigravity",
                "supported_adapter": True,
                "root": str((ag_brain if ag_brain.is_dir() else ag_conv).resolve()),
                "brain_root": str(ag_brain.resolve()) if ag_brain.is_dir() else None,
                "conversations_root": str(ag_conv.resolve()) if ag_conv.is_dir() else None,
                "session_count": count,
                "workspaces": [],
            })

    # 4. ChatGPT Official Export (explicit zip)
    if chatgpt_export is not None and Path(chatgpt_export).is_file():
        export_path = Path(chatgpt_export).resolve()
        found.append({
            "provider": "chatgpt_official",
            "display_name": "ChatGPT Official Export",
            "supported_adapter": True,
            "root": str(export_path),
            "sha256": _file_sha256(export_path),
            "session_count": 1,
            "workspaces": [],
        })

    # 5. Claude Code (CLI JSONL / .zst sessions)
    claude_projects = overrides.get("claude_code") or (user_home / ".claude" / "projects")
    if claude_projects.is_dir():
        try:
            raw_claude = sorted(
                (
                    p for p in claude_projects.rglob("*.jsonl*")
                    if p.is_file() and not p.is_symlink() and _claude_code._SESSION_NAME_RE.match(p.name)
                ),
                key=lambda p: p.stat().st_mtime,
                reverse=True,
            )
        except OSError:
            raw_claude = []
        claude_files: list[Path] = []
        for candidate in raw_claude[:200]:
            match = _claude_code._SESSION_NAME_RE.match(candidate.name)
            if not match:
                continue
            try:
                _claude_code.probe(candidate, {"conversation_id": match.group(1)})
                claude_files.append(candidate)
            except (OSError, ValueError):
                continue
        if claude_files:
            found.append({
                "provider": "claude_code",
                "display_name": "Claude Code",
                "supported_adapter": True,
                "root": str(claude_projects.resolve()),
                "session_count": len(claude_files),
                "session_files": [str(p.resolve()) for p in claude_files],
                "workspaces": [],
            })

    # 6. Gemini CLI (JSON chat sessions)
    gemini_tmp = overrides.get("gemini_cli") or (user_home / ".gemini" / "tmp")
    if gemini_tmp.is_dir():
        try:
            gemini_files = sorted(
                (p for p in gemini_tmp.glob("*/chats/session-*.json") if p.is_file() and not p.is_symlink()),
                key=lambda p: p.stat().st_mtime,
                reverse=True,
            )
        except OSError:
            gemini_files = []
        if gemini_files:
            found.append({
                "provider": "gemini_cli",
                "display_name": "Gemini CLI",
                "supported_adapter": True,
                "root": str(gemini_tmp.resolve()),
                "session_count": len(gemini_files),
                "session_files": [str(p.resolve()) for p in gemini_files[:200]],
                "workspaces": [],
            })

    # 7. Cline / Roo Code (VS Code globalStorage api_conversation_history.json)
    vscode_global = overrides.get("cline") or (
        Path(environ["APPDATA"]) / "Code" / "User" / "globalStorage"
        if environ.get("APPDATA")
        else user_home / ".config" / "Code" / "User" / "globalStorage"
    )
    cline_roots = [
        vscode_global / "saoudrizwan.claude-dev" / "tasks",
        vscode_global / "rooveterinaryinc.roo-cline" / "tasks",
    ]
    cline_files: list[Path] = []
    for croot in cline_roots:
        if croot.is_dir():
            try:
                cline_files.extend(
                    p for p in croot.glob("*/api_conversation_history.json") if p.is_file() and not p.is_symlink()
                )
            except OSError:
                continue
    if cline_files:
        cline_files.sort(key=lambda p: p.stat().st_mtime, reverse=True)
        found.append({
            "provider": "cline",
            "display_name": "Cline / Roo Code",
            "supported_adapter": True,
            "root": str(vscode_global.resolve()),
            "session_count": len(cline_files),
            "session_files": [str(p.resolve()) for p in cline_files[:200]],
            "workspaces": [],
        })

    # 8. Cursor (read-only state.vscdb SQLite stores)
    cursor_user = overrides.get("cursor") or (
        Path(environ["APPDATA"]) / "Cursor" / "User"
        if environ.get("APPDATA")
        else user_home / ".config" / "Cursor" / "User"
    )
    cursor_dbs: list[Path] = []
    if cursor_user.is_dir():
        for candidate in (cursor_user / "globalStorage" / "state.vscdb",):
            if candidate.is_file() and not candidate.is_symlink():
                cursor_dbs.append(candidate)
        ws_storage = cursor_user / "workspaceStorage"
        if ws_storage.is_dir():
            try:
                for db in ws_storage.glob("*/state.vscdb"):
                    if db.is_file() and not db.is_symlink():
                        cursor_dbs.append(db)
            except OSError:
                pass
    if cursor_dbs:
        cursor_dbs.sort(key=lambda p: p.stat().st_mtime, reverse=True)
        non_empty_dbs: list[Path] = []
        for db in cursor_dbs[:50]:
            try:
                _cursor.probe(db, {})
                non_empty_dbs.append(db)
            except Exception:
                continue
        if non_empty_dbs:
            found.append({
                "provider": "cursor",
                "display_name": "Cursor",
                "supported_adapter": True,
                "root": str(cursor_user.resolve()),
                "session_count": len(non_empty_dbs),
                "db_files": [str(p.resolve()) for p in non_empty_dbs],
                "workspaces": [],
            })

    return found


def discover_memory_plugins(
    *,
    workspaces: list[str] | None = None,
    home: Path | None = None,
    env: dict[str, str] | None = None,
    extra_files: list[Path] | None = None,
) -> list[dict]:
    """Read-only probe of common local memory plugin files (never reads credential files)."""
    user_home = Path(home) if home is not None else Path.home()
    environ = env if env is not None else dict(os.environ)
    candidates: list[dict] = []
    seen: set[str] = set()

    def _add(plugin: str, path: Path) -> None:
        try:
            if not path.is_file() or path.is_symlink():
                return
            resolved = str(path.resolve())
        except OSError:
            return
        key = resolved.lower()
        if key in seen:
            return
        if any(_SENSITIVE_DIR_RE.match(part) for part in Path(resolved).parts):
            return
        seen.add(key)
        candidates.append({"plugin": plugin, "path": resolved, "size": Path(resolved).stat().st_size})

    # Claude Code memory files
    claude_projects = user_home / ".claude" / "projects"
    if claude_projects.is_dir():
        try:
            for md in claude_projects.glob("*/memory/*.md"):
                _add("claude-memory", md)
        except OSError:
            pass
    _add("claude-memory", user_home / ".claude" / "CLAUDE.md")

    # Mnemon local stores
    mnemon_roots = [user_home / ".mnemon"]
    if environ.get("APPDATA"):
        mnemon_roots.append(Path(environ["APPDATA"]) / "mnemon")
    for root in mnemon_roots:
        if root.is_dir():
            try:
                for jf in root.glob("*.json"):
                    lname = jf.name.lower()
                    if "auth" not in lname and "key" not in lname and "token" not in lname:
                        _add("mnemon", jf)
            except OSError:
                pass

    # Workspace-scoped memory/rule files
    for ws in workspaces or []:
        ws_path = Path(ws)
        if not _is_safe_workspace(ws_path):
            continue
        _add("claude-md", ws_path / "CLAUDE.md")
        _add("cursor-rules", ws_path / ".cursorrules")
        rules_dir = ws_path / ".cursor" / "rules"
        if rules_dir.is_dir():
            try:
                for rule_file in rules_dir.glob("*.mdc"):
                    _add("cursor-rules", rule_file)
            except OSError:
                pass

    for extra in extra_files or []:
        _add("custom-memory", Path(extra))

    return candidates


def classify_memory_item(title: str, content: str, plugin: str = "") -> tuple[str, str]:
    """Deterministic zero-LLM classification into valid Hanlin (layer, kind)."""
    blob = f"{title} {content}".lower()
    if plugin in ("cursor-rules",) or any(hint in blob for hint in _RULE_HINTS):
        layer, kind = "M4", "Rule"
    elif any(hint in blob for hint in _VERDICT_HINTS):
        layer, kind = "M2", "Verdict"
    elif any(hint in blob for hint in _DECISION_HINTS):
        layer, kind = "M2", "Decision"
    elif any(hint in blob for hint in _HYPOTHESIS_HINTS):
        layer, kind = "M1", "Hypothesis"
    else:
        layer, kind = "M1", "Fact"
    assert layer_allows_kind(layer, kind)
    return layer, kind


def parse_memory_file(path: Path, plugin: str) -> list[dict]:
    """Parse Markdown bullet/section notes or JSON memory lists into structured items."""
    try:
        raw = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return []
    if not raw.strip():
        return []

    items: list[dict] = []
    if path.suffix.lower() == ".json":
        try:
            data = json.loads(raw)
        except ValueError:
            return []
        rows = data if isinstance(data, list) else (
            data.get("entries") or data.get("memories") or data.get("items") or []
            if isinstance(data, dict) else []
        )
        for idx, row in enumerate(rows):
            if not isinstance(row, dict):
                continue
            content = str(row.get("content") or row.get("text") or row.get("memory") or "").strip()
            if len(content) < 6:
                continue
            title = str(row.get("title") or row.get("summary") or content.splitlines()[0]).strip()
            items.append({
                "title": title[:MAX_TITLE_CHARS],
                "content": content[:MAX_CONTENT_CHARS],
                "plugin": plugin,
                "origin_path": str(path),
                "index": idx,
            })
        return items

    current_heading = path.stem
    for line in raw.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith("#"):
            current_heading = stripped.lstrip("#").strip() or path.stem
            continue
        bullet = re.sub(r"^(?:[-*+]|\d+[.)])\s+", "", stripped)
        if len(bullet) < 8:
            continue
        title = f"{current_heading}: {bullet}" if current_heading and current_heading not in bullet else bullet
        items.append({
            "title": title[:MAX_TITLE_CHARS],
            "content": bullet[:MAX_CONTENT_CHARS],
            "plugin": plugin,
            "origin_path": str(path),
        })
    return items


def _trace_memory_to_archive(service: Service, title: str, content: str) -> dict | None:
    """Best-effort FTS5 traceability against already-indexed local conversations."""
    tokens = [
        tok for tok in _TOKEN_RE.findall(f"{title} {content}")
        if tok.lower() not in _STOPWORDS
    ]
    if not tokens:
        return None
    queries = sorted(set(tokens), key=len, reverse=True)[:3]
    for q in queries:
        try:
            res = service.call("search_messages", {"query": q[:120], "limit": 5, "include_preview": True})
        except ServiceError:
            return None
        for hit in res.get("items", []):
            provider = hit.get("provider")
            cid = hit.get("conversation_id")
            if provider and provider != "dot" and cid:
                return {
                    "source_provider": provider,
                    "source_id": hit.get("source_id"),
                    "conversation_id": cid,
                    "node_key": hit.get("node_key"),
                    "matched_query": q,
                }
    return None


def import_external_memories(
    service: Service,
    project_id: str,
    plugin_files: list[dict],
    *,
    max_items: int = 200,
) -> dict:
    """Import external memory plugin entries into isolated Pending queue with best-effort tracing."""
    imported = 0
    traced = 0
    unverified = 0
    duplicates = 0
    failed = 0
    records: list[dict] = []

    for meta in plugin_files:
        if imported + duplicates >= max_items:
            break
        plugin = meta["plugin"]
        path = Path(meta["path"])
        parsed = parse_memory_file(path, plugin)
        for item in parsed:
            if imported + duplicates >= max_items:
                break
            layer, kind = classify_memory_item(item["title"], item["content"], plugin)
            trace = _trace_memory_to_archive(service, item["title"], item["content"])
            trace_status = "traced" if trace else "imported_unverified"
            rationale = f"[{trace_status}] 从本地记忆源({plugin})迁入: {path.name}"
            if trace:
                rationale += f" (匹配关键词: {trace['matched_query']})"

            args = {
                "project_id": project_id,
                "layer": layer,
                "kind": kind,
                "title": item["title"],
                "content": item["content"],
                "rationale": rationale[:500],
                "agent_name": f"onboarding:{plugin}"[:64],
            }
            if trace:
                args["source_provider"] = trace["source_provider"]
                if trace.get("source_id"):
                    args["source_id"] = trace["source_id"]
                args["conversation_id"] = trace["conversation_id"]
                if trace.get("node_key"):
                    args["node_key"] = trace["node_key"]

            try:
                resp = service.call("propose_memory", args)
            except ServiceError as exc:
                failed += 1
                records.append({"title": item["title"], "status": "failed", "error": exc.code})
                continue

            if resp.get("duplicate"):
                duplicates += 1
            else:
                imported += 1
                if trace:
                    traced += 1
                else:
                    unverified += 1
            records.append({
                "title": item["title"],
                "layer": layer,
                "kind": kind,
                "trace_status": trace_status,
                "proposal_id": resp.get("proposal_id"),
                "status": resp.get("status"),
            })

    return {
        "imported": imported,
        "traced": traced,
        "imported_unverified": unverified,
        "duplicates": duplicates,
        "failed": failed,
        "items": records,
    }


def _probe_local_http(host: str, port: int, path: str, timeout: float = 1.2) -> bool:
    conn = None
    try:
        conn = http.client.HTTPConnection(host, port, timeout=timeout)
        conn.request("GET", path, headers={"User-Agent": "hanlin-onboarding/1.0"})
        resp = conn.getresponse()
        resp.read(1024)
        return 200 <= resp.status < 500
    except OSError:
        return False
    finally:
        if conn is not None:
            try:
                conn.close()
            except OSError:
                pass


def _parse_endpoint(raw: str | None, default_host: str, default_port: int, default_prefix: str = "") -> tuple[str, int, str, str]:
    if not raw:
        scheme = "http"
        base = f"{scheme}://{default_host}:{default_port}{default_prefix}"
        return default_host, default_port, default_prefix, base
    cleaned = raw.strip().rstrip("/")
    parsed = urlparse(cleaned if "://" in cleaned else f"http://{cleaned}")
    host = parsed.hostname or default_host
    port = parsed.port or (443 if parsed.scheme == "https" else default_port)
    prefix = parsed.path.rstrip("/")
    return host, port, prefix, cleaned


def detect_model_gateways(
    *,
    env: dict[str, str] | None = None,
    probe_fn: Callable[[str, int, str], bool] = _probe_local_http,
) -> list[dict]:
    """Explicitly probe localhost gateways without ever reading third-party credential files."""
    environ = env if env is not None else dict(os.environ)
    detected: list[dict] = []

    m_host, m_port, m_prefix, m_base = _parse_endpoint(
        environ.get("MAGPIE_BASE_URL"), LOCALHOST, DEFAULT_MAGPIE_PORT, "/v1"
    )
    if probe_fn(m_host, m_port, f"{m_prefix}/models"):
        detected.append({
            "kind": "magpie",
            "display_name": "Magpie 本地网关",
            "base_url": m_base,
            "requires_api_key": False,
        })

    o_host, o_port, o_prefix, o_base = _parse_endpoint(
        environ.get("OLLAMA_HOST"), LOCALHOST, DEFAULT_OLLAMA_PORT, ""
    )
    if probe_fn(o_host, o_port, f"{o_prefix}/api/tags"):
        detected.append({
            "kind": "ollama",
            "display_name": "Ollama 本地模型服务",
            "base_url": o_base,
            "requires_api_key": False,
        })

    if environ.get("OPENAI_BASE_URL"):
        detected.append({
            "kind": "openai_compatible_env",
            "display_name": "环境变量 OPENAI_BASE_URL",
            "base_url": environ["OPENAI_BASE_URL"].strip().rstrip("/"),
            "api_key_env": "OPENAI_API_KEY" if environ.get("OPENAI_API_KEY") else None,
            "requires_api_key": True,
        })

    return detected


def build_wangchao_mcp_config(
    *,
    entry_script: Path,
    data_root: Path,
    config_path: Path,
    project_id: str,
    profile: str = "hanlin-compact",
    allow_propose: bool = True,
    python_exe: str = "python",
) -> dict:
    """Build ready-to-paste unified Wangchao Protocol v1 MCP config (works standalone with Hanlin)."""
    args = [
        "-I",
        "-B",
        str(entry_script.resolve()),
        "--data-root",
        str(data_root.resolve()),
        "--config",
        str(config_path.resolve()),
        "--project",
        project_id,
        "mcp",
        "--profile",
        profile,
    ]
    if allow_propose:
        args.append("--allow-propose")
    return {
        "mcpServers": {
            "wangchao": {
                "command": python_exe,
                "args": args,
            }
        }
    }


def _build_config_payload(
    *,
    data_root: Path,
    project_id: str,
    selected_agents: list[dict],
    selected_workspaces: list[str],
) -> dict:
    memory_dir = data_root / "memory"
    memory_file = memory_dir / "memory.json"
    proposal_dir = memory_dir / "proposals"

    sources: list[dict] = []
    discovery_entries: list[dict] = []
    workspaces = [ws for ws in selected_workspaces if _is_safe_workspace(Path(ws))]

    for idx, agent in enumerate(selected_agents, start=1):
        provider = agent["provider"]
        if not agent.get("supported_adapter"):
            continue
        if provider == "chatgpt_official":
            sources.append({
                "provider": "chatgpt_official",
                "source_id": f"chatgpt-export-{idx}",
                "path": agent["root"],
                "sha256": agent["sha256"],
                "permission_scope": "local",
                "project_id": project_id,
            })
        elif provider == "codex" and workspaces:
            discovery_entries.append({
                "provider": "codex",
                "source_id": f"codex-local-{idx}",
                "project_id": project_id,
                "permission_scope": "local_audit",
                "enabled": True,
                "sessions_root": agent["root"],
                "workspaces": workspaces,
                "include_subworkspaces": True,
            })
        elif provider == "dsh" and workspaces:
            for ws_idx, ws in enumerate(workspaces, start=1):
                discovery_entries.append({
                    "provider": "dsh",
                    "source_id": f"dsh-local-{idx}-{ws_idx}",
                    "project_id": project_id,
                    "permission_scope": "local_audit",
                    "enabled": True,
                    "workspace": ws,
                    "sessions_root": agent["root"],
                    "include_subworkspaces": True,
                })
        elif provider == "antigravity" and workspaces and agent.get("brain_root"):
            entry = {
                "provider": "antigravity",
                "source_id": f"ag-local-{idx}",
                "project_id": project_id,
                "permission_scope": "local_audit",
                "enabled": True,
                "workspaces": workspaces,
                "include_subworkspaces": True,
                "brain_root": agent["brain_root"],
            }
            if agent.get("conversations_root"):
                entry["conversations_root"] = agent["conversations_root"]
            discovery_entries.append(entry)
        elif provider == "claude_code":
            for s_idx, sf in enumerate(agent.get("session_files") or [], start=1):
                sf_path = Path(sf)
                match = _claude_code._SESSION_NAME_RE.match(sf_path.name)
                cid = match.group(1) if match else sf_path.stem
                sources.append({
                    "provider": "claude_code",
                    "source_id": f"claude-code-{idx}-{s_idx}",
                    "path": sf,
                    "conversation_id": cid,
                    "permission_scope": "local_audit",
                    "project_id": project_id,
                })
        elif provider == "gemini_cli":
            for s_idx, sf in enumerate(agent.get("session_files") or [], start=1):
                sources.append({
                    "provider": "gemini_cli",
                    "source_id": f"gemini-cli-{idx}-{s_idx}",
                    "path": sf,
                    "permission_scope": "local_audit",
                    "project_id": project_id,
                })
        elif provider == "cline":
            for s_idx, sf in enumerate(agent.get("session_files") or [], start=1):
                sf_path = Path(sf)
                sources.append({
                    "provider": "cline",
                    "source_id": f"cline-{idx}-{s_idx}",
                    "path": sf,
                    "conversation_id": sf_path.parent.name,
                    "permission_scope": "local_audit",
                    "project_id": project_id,
                })
        elif provider == "cursor":
            for s_idx, db_file in enumerate(agent.get("db_files") or [], start=1):
                sources.append({
                    "provider": "cursor",
                    "source_id": f"cursor-db-{idx}-{s_idx}",
                    "path": db_file,
                    "permission_scope": "local_audit",
                    "project_id": project_id,
                })
        elif provider == "claude_export":
            sources.append({
                "provider": "claude_export",
                "source_id": f"claude-export-{idx}",
                "path": agent["root"],
                "sha256": agent["sha256"],
                "permission_scope": "local",
                "project_id": project_id,
            })

    payload: dict = {
        "strict_scope": False,
        "metrics": True,
        "sources": sources,
        "memory_store": {
            "path": str(memory_file.resolve()),
            "allowed_projects": [project_id],
            "proposal_queue_dir": str(proposal_dir.resolve()),
        },
    }
    if workspaces:
        payload["allowed_workspaces"] = workspaces
    if discovery_entries:
        payload["discovery"] = discovery_entries
    return payload


def _ask_yes_no(prompt: str, *, default: bool, stdin: TextIO, stdout: TextIO, non_interactive: bool) -> bool:
    if non_interactive:
        return default
    suffix = " [Y/n]: " if default else " [y/N]: "
    stdout.write(prompt + suffix)
    stdout.flush()
    line = stdin.readline()
    if not line:
        return default
    ans = line.strip().lower()
    if not ans:
        return default
    return ans in ("y", "yes", "1", "true", "是")


def _ask_text(prompt: str, *, default: str, stdin: TextIO, stdout: TextIO, non_interactive: bool) -> str:
    if non_interactive:
        return default
    suffix = f" [{default}]: " if default else ": "
    stdout.write(prompt + suffix)
    stdout.flush()
    line = stdin.readline()
    if not line:
        return default
    val = line.strip()
    return val if val else default


def run_onboarding(
    *,
    data_root: Path,
    config_path: Path,
    project_id: str = DEFAULT_PROJECT_ID,
    chatgpt_export: Path | None = None,
    extra_workspaces: list[str] | None = None,
    extra_memory_files: list[Path] | None = None,
    profile: str = "hanlin-compact",
    yes: bool = False,
    dry_run: bool = False,
    skip_memory_import: bool = False,
    skip_gateway_probe: bool = False,
    home: Path | None = None,
    env: dict[str, str] | None = None,
    extra_agent_roots: dict[str, Path] | None = None,
    probe_fn: Callable[[str, int, str], bool] = _probe_local_http,
    stdin: TextIO | None = None,
    stdout: TextIO | None = None,
) -> dict:
    """Execute the 4-stage zero-model-first onboarding flow."""
    in_stream = stdin if stdin is not None else sys.stdin
    out_stream = stdout if stdout is not None else sys.stdout
    non_interactive = yes or dry_run

    if not IDENTIFIER.fullmatch(project_id):
        raise ServiceError("INVALID_ARGUMENT", "project_id 必须是合法标识符（字母/数字/下划线/连字符）")

    # Stage 1: Auto-discover local agents
    agents = discover_local_agents(
        home=home,
        env=env,
        extra_roots=extra_agent_roots,
        chatgpt_export=chatgpt_export,
    )
    candidate_workspaces: list[str] = []
    seen_ws: set[str] = set()
    for ws in extra_workspaces or []:
        p = Path(ws)
        if _is_safe_workspace(p) and str(p).lower() not in seen_ws:
            seen_ws.add(str(p).lower())
            candidate_workspaces.append(str(p.resolve()))
    for agent in agents:
        for ws in agent.get("workspaces", []):
            if str(ws).lower() not in seen_ws:
                seen_ws.add(str(ws).lower())
                candidate_workspaces.append(ws)

    selected_agents: list[dict] = []
    for agent in agents:
        if not agent.get("supported_adapter"):
            continue
        if _ask_yes_no(
            f"发现本地 Agent [{agent['display_name']}] ({agent['session_count']} 个会话，路径: {agent['root']})，是否纳入翰林？",
            default=True,
            stdin=in_stream,
            stdout=out_stream,
            non_interactive=non_interactive,
        ):
            selected_agents.append(agent)

    if selected_agents and not candidate_workspaces and any(a["provider"] in ("codex", "dsh", "antigravity") for a in selected_agents):
        ws_input = _ask_text(
            "请输入要授权扫描的工作区绝对路径（留空则仅使用当前目录）",
            default=str(Path.cwd().resolve()),
            stdin=in_stream,
            stdout=out_stream,
            non_interactive=non_interactive,
        )
        if ws_input and _is_safe_workspace(Path(ws_input)):
            candidate_workspaces.append(str(Path(ws_input).resolve()))

    config_payload = _build_config_payload(
        data_root=data_root,
        project_id=project_id,
        selected_agents=selected_agents,
        selected_workspaces=candidate_workspaces,
    )

    # Stage 2: Discover existing memory plugins
    memory_plugins = [] if skip_memory_import else discover_memory_plugins(
        workspaces=candidate_workspaces,
        home=home,
        env=env,
        extra_files=extra_memory_files,
    )
    do_import_memories = False
    if memory_plugins:
        do_import_memories = _ask_yes_no(
            f"检测到 {len(memory_plugins)} 个本地记忆文件/插件，是否同步到翰林待审队列并尝试溯源原始对话？",
            default=True,
            stdin=in_stream,
            stdout=out_stream,
            non_interactive=non_interactive,
        )

    # Stage 3: Detect local model gateways (explicit opt-in; never reads third-party secret files)
    gateways = [] if skip_gateway_probe else detect_model_gateways(env=env, probe_fn=probe_fn)
    model_config: dict = {"mode": "zero_model_first", "gateway": None}
    if gateways:
        primary = gateways[0]
        if _ask_yes_no(
            f"检测到本地模型网关 [{primary['display_name']}] ({primary['base_url']})，是否授权用于后续经验总结？",
            default=True,
            stdin=in_stream,
            stdout=out_stream,
            non_interactive=non_interactive,
        ):
            model_config = {
                "mode": "gateway",
                "gateway": primary,
            }
    elif not non_interactive:
        if _ask_yes_no(
            "未检测到本地 Magpie/Ollama 网关。是否现在接入自定义 OpenAI 兼容 API（也可跳过，零模型能力将先行启用）？",
            default=False,
            stdin=in_stream,
            stdout=out_stream,
            non_interactive=non_interactive,
        ):
            base_url = _ask_text("请输入 API Base URL", default="", stdin=in_stream, stdout=out_stream, non_interactive=False)
            key_env = _ask_text(
                "请输入存放 API Key 的环境变量名（翰林不落盘明文密钥）",
                default="OPENAI_API_KEY",
                stdin=in_stream,
                stdout=out_stream,
                non_interactive=False,
            )
            if base_url:
                model_config = {
                    "mode": "custom_api_env",
                    "gateway": {
                        "kind": "openai_compatible",
                        "base_url": base_url.rstrip("/"),
                        "api_key_env": key_env,
                    },
                }

    entry_script = Path(__file__).resolve().parents[1] / "hanlin-entry.py"
    mcp_config = build_wangchao_mcp_config(
        entry_script=entry_script,
        data_root=data_root,
        config_path=config_path,
        project_id=project_id,
        profile=profile,
        allow_propose=True,
    )

    result: dict = {
        "ok": True,
        "dry_run": dry_run,
        "protocol": "wangchao/v1",
        "domains": ["hanlin"],
        "project_id": project_id,
        "data_root": str(data_root.resolve()),
        "config_path": str(config_path.resolve()),
        "discovered_agents": agents,
        "selected_agents": [a["provider"] for a in selected_agents],
        "selected_workspaces": candidate_workspaces,
        "discovered_memory_plugins": memory_plugins,
        "detected_gateways": gateways,
        "model_setup": model_config,
        "zero_model_features_ready": [
            "full_text_search (SQLite FTS5)",
            "verbatim_evidence_trace (trace_evidence)",
            "isolated_pending_memory_queue (propose_memory)",
            "unified_wangchao_v1_mcp",
        ],
        "mcp_config": mcp_config,
    }

    if dry_run:
        result["planned_config"] = config_payload
        return result

    # Materialize data_root + config.json BEFORE init (vault.initialize only accepts empty dir or config.json-only)
    data_root.mkdir(parents=True, exist_ok=True)
    config_path.parent.mkdir(parents=True, exist_ok=True)
    atomic_json(config_path, config_payload)

    admin_service = Service(data_root, config_path, None, require_strict=False)
    if not (data_root / "index" / "archive.sqlite3").exists():
        result["init"] = admin_service.call("init", {})
    else:
        result["init"] = {"status": "already_initialized"}

    # Materialize empty versioned memory.json skeleton and isolated proposals dir after vault init
    memory_dir = data_root / "memory"
    memory_dir.mkdir(parents=True, exist_ok=True)
    (memory_dir / "proposals").mkdir(parents=True, exist_ok=True)
    memory_file = memory_dir / "memory.json"
    if not memory_file.exists():
        atomic_json(memory_file, {"version": MEMORY_VERSION, "entries": []})

    # Initial zero-model scan
    result["scan"] = admin_service.call("scan", {})

    # Stage 2 execution: import external memories with best-effort traceability (project-scoped)
    if do_import_memories and memory_plugins:
        project_service = Service(data_root, config_path, project_id, require_strict=False)
        result["memory_import"] = import_external_memories(project_service, project_id, memory_plugins)
    else:
        result["memory_import"] = {"skipped": True, "imported": 0}

    # Save non-secret onboarding state
    state_payload = {
        "updated_at": now(),
        "protocol": "wangchao/v1",
        "project_id": project_id,
        "profile": profile,
        "selected_agents": result["selected_agents"],
        "selected_workspaces": candidate_workspaces,
        "model_setup": model_config,
    }
    atomic_json(data_root / "onboarding-state.json", state_payload)
    return result
