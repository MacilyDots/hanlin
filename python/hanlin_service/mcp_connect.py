"""Safe, zero-dependency multi-host MCP auto-discovery & config merger (Python parity).

Invariants:
- Only targets known local AI client config locations whose host directory exists.
- Refuses symlinks before reading or writing.
- Always supports dry-run preview before any write.
- Always writes an exclusive timestamped backup before modifying an existing config file.
- Preserves all other keys, comments (TOML), and existing MCP servers; only touches `wangchao`.
"""

from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shutil
import sys
from typing import Any

from .vault import ServiceError


def _is_plain_file(path: Path) -> bool:
    try:
        return not path.is_symlink() and path.is_file()
    except OSError:
        return False


def _is_real_dir(path: Path) -> bool:
    try:
        return not path.is_symlink() and path.is_dir()
    except OSError:
        return False


def _resolve_app_data(user_home: Path, env: dict[str, str], platform: str) -> Path:
    if platform == "win32":
        raw = env.get("APPDATA")
        return Path(raw).resolve() if raw else (user_home / "AppData" / "Roaming")
    if platform == "darwin":
        return user_home / "Library" / "Application Support"
    raw = env.get("XDG_CONFIG_HOME")
    return Path(raw).resolve() if raw else (user_home / ".config")


def _host_specs(
    *,
    home: Path | None = None,
    env: dict[str, str] | None = None,
    platform: str | None = None,
) -> list[dict[str, Any]]:
    user_home = (home or Path.home()).resolve()
    active_env = dict(os.environ if env is None else env)
    active_platform = sys.platform if platform is None else platform
    app_data = _resolve_app_data(user_home, active_env, active_platform)
    vscode_storage = app_data / "Code" / "User" / "globalStorage"

    return [
        {
            "id": "cursor",
            "display_name": "Cursor",
            "format": "json",
            "root_key": "mcpServers",
            "detect_dir": user_home / ".cursor",
            "config_path": user_home / ".cursor" / "mcp.json",
        },
        {
            "id": "claude_desktop",
            "display_name": "Claude Desktop",
            "format": "json",
            "root_key": "mcpServers",
            "detect_dir": app_data / "Claude",
            "config_path": app_data / "Claude" / "claude_desktop_config.json",
        },
        {
            "id": "claude_code",
            "display_name": "Claude Code",
            "format": "json",
            "root_key": "mcpServers",
            "detect_dir": user_home / ".claude",
            "config_path": user_home / ".claude.json",
        },
        {
            "id": "codex",
            "display_name": "OpenAI Codex CLI",
            "format": "toml",
            "root_key": "mcp_servers",
            "detect_dir": user_home / ".codex",
            "config_path": user_home / ".codex" / "config.toml",
        },
        {
            "id": "gemini_cli",
            "display_name": "Gemini CLI",
            "format": "json",
            "root_key": "mcpServers",
            "detect_dir": user_home / ".gemini",
            "config_path": user_home / ".gemini" / "settings.json",
        },
        {
            "id": "windsurf",
            "display_name": "Windsurf",
            "format": "json",
            "root_key": "mcpServers",
            "detect_dir": user_home / ".codeium" / "windsurf",
            "config_path": user_home / ".codeium" / "windsurf" / "mcp_config.json",
        },
        {
            "id": "cline",
            "display_name": "Cline (VS Code)",
            "format": "json",
            "root_key": "mcpServers",
            "detect_dir": vscode_storage / "saoudrizwan.claude-dev",
            "config_path": vscode_storage / "saoudrizwan.claude-dev" / "settings" / "cline_mcp_settings.json",
        },
        {
            "id": "roo_code",
            "display_name": "Roo Code (VS Code)",
            "format": "json",
            "root_key": "mcpServers",
            "detect_dir": vscode_storage / "rooveterinaryinc.roo-cline",
            "config_path": vscode_storage / "rooveterinaryinc.roo-cline" / "settings" / "cline_mcp_settings.json",
        },
    ]


def _toml_basic_string(value: str) -> str:
    escaped = (
        str(value)
        .replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\r", "\\r")
        .replace("\n", "\\n")
        .replace("\t", "\\t")
    )
    return f'"{escaped}"'


def render_toml_wangchao_block(server_spec: dict[str, Any]) -> str:
    command = _toml_basic_string(server_spec["command"])
    args = ", ".join(_toml_basic_string(a) for a in server_spec.get("args", []))
    return f"[mcp_servers.wangchao]\ncommand = {command}\nargs = [{args}]\n"


def _find_toml_section(text: str, section_header: str) -> tuple[int, int, list[str]]:
    lines = text.splitlines()
    start_re = re.compile(rf"^\s*\[{re.escape(section_header)}\]\s*(?:#.*)?$")
    table_re = re.compile(r"^\s*\[(?:\[)?[^\]\r\n]+\](?:\])?\s*(?:#.*)?$")
    start_line = -1
    end_line = len(lines)
    for idx, line in enumerate(lines):
        if start_line < 0:
            if start_re.match(line):
                start_line = idx
        elif table_re.match(line):
            end_line = idx
            break
    return start_line, end_line, lines


def _has_wangchao_json(file_path: Path, root_key: str) -> bool:
    if not _is_plain_file(file_path):
        return False
    try:
        parsed = json.loads(file_path.read_text(encoding="utf-8"))
        return isinstance(parsed, dict) and isinstance(parsed.get(root_key), dict) and "wangchao" in parsed[root_key]
    except Exception:
        return False


def _has_wangchao_toml(file_path: Path) -> bool:
    if not _is_plain_file(file_path):
        return False
    try:
        start_line, _, _ = _find_toml_section(file_path.read_text(encoding="utf-8"), "mcp_servers.wangchao")
        return start_line >= 0
    except Exception:
        return False


def _backup_exclusive(file_path: Path) -> Path:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    base = f"{file_path.name}.bak-hanlin-mcp-{stamp}"
    candidate = file_path.parent / base
    idx = 2
    while candidate.exists():
        candidate = file_path.parent / f"{base}-{idx}"
        idx += 1
    fd = os.open(str(candidate), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as dst, file_path.open("rb") as src:
            shutil.copyfileobj(src, dst)
    except Exception:
        try:
            candidate.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    return candidate


def _atomic_write_text(file_path: Path, text: str) -> None:
    file_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = file_path.parent / f".{file_path.name}.{os.getpid()}.tmp"
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, file_path)
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def discover_mcp_hosts(
    *,
    home: Path | None = None,
    env: dict[str, str] | None = None,
    platform: str | None = None,
) -> list[dict[str, Any]]:
    hosts: list[dict[str, Any]] = []
    for spec in _host_specs(home=home, env=env, platform=platform):
        cfg_path: Path = spec["config_path"]
        detect_dir: Path = spec["detect_dir"]
        config_exists = _is_plain_file(cfg_path)
        installed = config_exists or _is_real_dir(detect_dir)
        already_connected = False
        if config_exists:
            already_connected = (
                _has_wangchao_toml(cfg_path)
                if spec["format"] == "toml"
                else _has_wangchao_json(cfg_path, spec["root_key"])
            )
        hosts.append(
            {
                "id": spec["id"],
                "display_name": spec["display_name"],
                "format": spec["format"],
                "config_path": str(cfg_path),
                "config_exists": config_exists,
                "installed": installed,
                "already_connected": already_connected,
                "status": "not_installed" if not installed else ("connected" if already_connected else "ready"),
            }
        )
    return hosts


def apply_mcp_connect(
    *,
    target_ids: list[str],
    mcp_server_spec: dict[str, Any],
    dry_run: bool = True,
    overwrite_existing: bool = False,
    home: Path | None = None,
    env: dict[str, str] | None = None,
    platform: str | None = None,
) -> dict[str, Any]:
    if (
        not isinstance(mcp_server_spec, dict)
        or not isinstance(mcp_server_spec.get("command"), str)
        or not isinstance(mcp_server_spec.get("args"), list)
    ):
        raise ServiceError("INVALID_ARGUMENT", "mcp_server_spec 必须包含 command 与 args")
    if not target_ids:
        raise ServiceError("INVALID_ARGUMENT", "请至少选择一个要接入的目标客户端")

    specs_by_id = {s["id"]: s for s in _host_specs(home=home, env=env, platform=platform)}
    hosts_by_id = {h["id"]: h for h in discover_mcp_hosts(home=home, env=env, platform=platform)}
    clean_server = {
        "command": str(mcp_server_spec["command"]),
        "args": [str(a) for a in mcp_server_spec["args"]],
    }

    results: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw_id in target_ids:
        host_id = str(raw_id or "").strip()
        if not host_id or host_id in seen:
            continue
        seen.add(host_id)
        spec = specs_by_id.get(host_id)
        host = hosts_by_id.get(host_id)
        if not spec or not host:
            results.append({"id": host_id, "ok": False, "action": "error", "error": "不支持的客户端标识"})
            continue
        cfg_path: Path = spec["config_path"]
        if not host["installed"]:
            results.append(
                {
                    "id": host_id,
                    "display_name": spec["display_name"],
                    "config_path": str(cfg_path),
                    "format": spec["format"],
                    "ok": False,
                    "action": "skip_not_installed",
                    "error": "未检测到该客户端配置目录，已跳过",
                }
            )
            continue
        if cfg_path.is_symlink() or cfg_path.parent.is_symlink():
            results.append(
                {
                    "id": host_id,
                    "display_name": spec["display_name"],
                    "config_path": str(cfg_path),
                    "format": spec["format"],
                    "ok": False,
                    "action": "error",
                    "error": "目标路径为符号链接，已拒绝写入",
                }
            )
            continue
        if host["already_connected"] and not overwrite_existing:
            results.append(
                {
                    "id": host_id,
                    "display_name": spec["display_name"],
                    "config_path": str(cfg_path),
                    "format": spec["format"],
                    "ok": True,
                    "action": "skip_connected",
                    "backup_file": None,
                }
            )
            continue

        action = "create" if not host["config_exists"] else ("update" if host["already_connected"] else "merge")
        backup_file: str | None = None

        if spec["format"] == "json":
            existing_doc: dict[str, Any] = {}
            if host["config_exists"]:
                try:
                    parsed = json.loads(cfg_path.read_text(encoding="utf-8"))
                    if not isinstance(parsed, dict):
                        raise ValueError("JSON 根节点必须是对象")
                    existing_doc = parsed
                except Exception as exc:
                    results.append(
                        {
                            "id": host_id,
                            "display_name": spec["display_name"],
                            "config_path": str(cfg_path),
                            "format": spec["format"],
                            "ok": False,
                            "action": "error",
                            "error": f"原 JSON 无法解析，已拒绝覆写：{exc}",
                        }
                    )
                    continue
            next_doc = dict(existing_doc)
            servers = next_doc.get(spec["root_key"])
            if not isinstance(servers, dict):
                servers = {}
            else:
                servers = dict(servers)
            servers["wangchao"] = clean_server
            next_doc[spec["root_key"]] = servers
            if not dry_run:
                cfg_path.parent.mkdir(parents=True, exist_ok=True)
                if host["config_exists"]:
                    backup_file = str(_backup_exclusive(cfg_path))
                _atomic_write_text(cfg_path, json.dumps(next_doc, ensure_ascii=False, indent=2) + "\n")
            results.append(
                {
                    "id": host_id,
                    "display_name": spec["display_name"],
                    "config_path": str(cfg_path),
                    "format": spec["format"],
                    "ok": True,
                    "action": action,
                    "backup_file": backup_file,
                    "snippet": json.dumps({spec["root_key"]: {"wangchao": clean_server}}, ensure_ascii=False, indent=2),
                }
            )
            continue

        block = render_toml_wangchao_block(clean_server)
        existing_text = cfg_path.read_text(encoding="utf-8") if host["config_exists"] else ""
        start_line, end_line, lines = _find_toml_section(existing_text, "mcp_servers.wangchao")
        if start_line >= 0:
            before = "\n".join(lines[:start_line]).rstrip()
            after = "\n".join(lines[end_line:]).lstrip()
            parts = [p for p in (before, block.rstrip(), after) if p]
            next_text = "\n\n".join(parts) + "\n"
        elif existing_text.strip():
            next_text = existing_text.rstrip() + "\n\n" + block
        else:
            next_text = block
        if not dry_run:
            cfg_path.parent.mkdir(parents=True, exist_ok=True)
            if host["config_exists"]:
                backup_file = str(_backup_exclusive(cfg_path))
            _atomic_write_text(cfg_path, next_text)
        results.append(
            {
                "id": host_id,
                "display_name": spec["display_name"],
                "config_path": str(cfg_path),
                "format": spec["format"],
                "ok": True,
                "action": action,
                "backup_file": backup_file,
                "snippet": block.rstrip(),
            }
        )

    return {
        "ok": True,
        "dry_run": bool(dry_run),
        "protocol": "wangchao/v1",
        "results": results,
        "hosts": discover_mcp_hosts(home=home, env=env, platform=platform),
    }
