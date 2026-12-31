"""Read-only cross-client project status and neutral handoff card projection.

Zero LLM calls, zero write side effects, strict Dot isolation, and fail-closed
revocation enforcement inherited from Vault/Access.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
from typing import Any

from . import memory
from .adapters import clean
from .vault import ServiceError, digest, encode, require


PROVIDER_LABELS = {
    "dsh": "DSH",
    "antigravity": "Antigravity",
    "codex": "Codex",
    "chatgpt_official": "ChatGPT",
    "chatgpt_incremental": "ChatGPT",
}
DYNAMIC_CLIENT_PROVIDERS = frozenset(("dsh", "antigravity", "codex"))
_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)
_PATH_EXTRACT_RE = re.compile(
    r"[A-Za-z]:\\[^\s\"'`<>|*?()\[\]{},;，。！？、；：（）【】「」]+"
)
_NOISE_PATH_RE = re.compile(
    r"(?:^|[\\/])(?:_tmp|temp|tmp|rollback|node_modules|\.git|\.pytest_cache|__pycache__)(?:[\\/]|$)",
    re.IGNORECASE,
)
_USER_HOME = ""
try:
    _USER_HOME = str(Path.home()).lower()
except RuntimeError:
    _fallback_home = os.path.expanduser("~")
    if _fallback_home and _fallback_home != "~":
        _USER_HOME = _fallback_home.lower()
_COARSE_ROOTS = frozenset(filter(None, (
    _USER_HOME,
    f"{_USER_HOME}\\.dsh" if _USER_HOME else "",
)))
_SENSITIVE_PATH_RE = re.compile(
    r"(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.credentials(?:\.[^\\/]*)?|credentials\.[^\\/]*|"
    r"secrets?\.[^\\/]*|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|auth\.json|cookies?\.[^\\/]*|"
    r"[^\\/]*\.(?:pem|key|pfx|p12|jks|kdbx))$",
    re.IGNORECASE,
)
_SENSITIVE_TEXT_RE = re.compile(
    r"(?:api[_-]?key|secret|password|passphrase|credential|private[_-]?key)\s*[:=：＝]\s*\S+"
    r"|(?:token|auth(?:orization)?)\s*[:=：＝]\s*(?:bearer\s+)?[A-Za-z0-9._~+/-]{12,}"
    r"|bearer\s+[A-Za-z0-9._~+/-]{12,}"
    r"|-----BEGIN [A-Z ]*PRIVATE KEY-----"
    r"|sk-[A-Za-z0-9_-]{16,}"
    r"|AKIA[0-9A-Z]{16}"
    r"|gh[pousr]_[A-Za-z0-9]{20,}"
    r"|xox[baprs]-[A-Za-z0-9-]{10,}"
    r"|(?:密码|密钥|凭据|令牌|口令|私钥)\s*[:=：＝]\s*\S+",
    re.IGNORECASE,
)
_REDACTION_MARKER_RE = re.compile(r"\[已脱敏/[^\]]+\]")
_WHITESPACE_RE = re.compile(r"\s+")


def _is_sensitive_text(text: str) -> bool:
    return bool(_SENSITIVE_TEXT_RE.search(text))


def _redact_sensitive_paths(text: str) -> str:
    def _repl(match: re.Match[str]) -> str:
        raw = match.group(0)
        trimmed = raw.rstrip(".,:;!?`'\")]\\")
        if _SENSITIVE_PATH_RE.search(trimmed):
            return "[已脱敏路径]" + raw[len(trimmed):]
        return raw

    return _PATH_EXTRACT_RE.sub(_repl, text)


def _compact_snippet(text: Any, max_len: int = 140) -> str:
    if not isinstance(text, str):
        return ""
    cleaned, redactions = clean(text)
    if redactions or _is_sensitive_text(text) or _REDACTION_MARKER_RE.search(cleaned):
        return ""
    safe = _redact_sensitive_paths(cleaned)
    one_line = _WHITESPACE_RE.sub(" ", safe).strip()
    if not one_line:
        return ""
    return one_line if len(one_line) <= max_len else one_line[: max_len - 1] + "…"


def _normalize_windows_path(raw: str) -> str:
    # 将嵌套 JSON 转义造成的双反斜杠归一为单反斜杠
    norm = re.sub(r"\\{2,}", r"\\", raw)
    return norm.rstrip(".,:;!?`'\")]\\")


def _is_coarse_or_noise_path(norm: str) -> bool:
    low = norm.lower()
    if low in _COARSE_ROOTS:
        return True
    if _NOISE_PATH_RE.search(norm):
        return True
    parts = [p for p in norm.split("\\") if p]
    # 过滤单盘符或仅两级且无扩展名的泛目录（如 C:\Users）
    if len(parts) <= 2 and "." not in (parts[-1] if parts else ""):
        return True
    return False


def _extract_safe_paths(text: Any, limit: int = 5) -> list[str]:
    if not isinstance(text, str) or not text:
        return []
    out: list[str] = []
    seen: set[str] = set()
    for match in _PATH_EXTRACT_RE.finditer(text):
        raw = _normalize_windows_path(match.group(0))
        if len(raw) < 4 or len(raw) > 220:
            continue
        if _is_coarse_or_noise_path(raw):
            continue
        if _SENSITIVE_PATH_RE.search(raw) or _is_sensitive_text(raw):
            continue
        cleaned, redactions = clean(raw)
        if redactions or cleaned != raw:
            continue
        key = raw.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(raw)
        if len(out) >= limit:
            break
    return out


def _parse_iso_dt(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _format_ts(value: Any) -> str:
    if isinstance(value, int) and value > 0:
        dt = datetime.fromtimestamp(value / 1000.0, tz=timezone.utc)
        return dt.strftime("%Y-%m-%d %H:%M UTC")
    dt = _parse_iso_dt(value)
    if dt is not None:
        return dt.strftime("%Y-%m-%d %H:%M UTC")
    return "未知时间"


def _entry_anchor(entry: dict) -> str:
    entry_id = str(entry.get("id") or "unknown")
    rev_src = [
        entry_id,
        entry.get("version", 1),
        entry.get("updatedAt"),
        entry.get("content") or "",
    ]
    rev8 = digest(encode(rev_src))[:8]
    return f"[{entry_id}@{rev8}]"


def _entry_dedup_text(entry: dict) -> str:
    raw = entry.get("content")
    text = raw if isinstance(raw, str) else ""
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict) and isinstance(parsed.get("summary"), str) and parsed["summary"].strip():
            text = parsed["summary"].strip()
    except (ValueError, TypeError):
        pass
    cleaned = _compact_snippet(text, 2000)
    if cleaned:
        return cleaned
    return _compact_snippet(entry.get("title"), 2000) or str(entry.get("id") or "")


def _handoff_citation(entry: dict) -> dict:
    citation = memory._source_citation(entry)
    citation["anchor"] = _entry_anchor(entry)
    return citation


def _dedupe_project_entries(rows: list[dict]) -> tuple[list[tuple[dict, list[dict]]], int]:
    """Deterministic zero-LLM fingerprint deduplication for project handoff entries."""
    ordered = sorted(rows, key=memory._sort_key)
    groups: dict[str, tuple[dict, list[dict]]] = {}
    order_keys: list[str] = []
    deduped_count = 0
    for entry in ordered:
        fp = memory.text_fingerprint(_entry_dedup_text(entry))
        if fp not in groups:
            groups[fp] = (entry, [])
            order_keys.append(fp)
        else:
            groups[fp][1].append(entry)
            deduped_count += 1
    return [groups[fp] for fp in order_keys], deduped_count


def _dedupe_recent_sessions(sessions: list[dict]) -> tuple[list[dict], int]:
    """Fold sessions with identical normalized (title, summary) while retaining all session refs."""
    deduped: list[dict] = []
    by_fp: dict[tuple[str, str], dict] = {}
    deduped_count = 0
    for session in sessions:
        title = str(session.get("title") or "").strip()
        summary = str(session.get("summary") or "").strip()
        if title and summary:
            key = (memory.text_fingerprint(title), memory.text_fingerprint(summary))
        else:
            key = ("", str(session.get("conversation_id") or ""))
        if key not in by_fp:
            by_fp[key] = session
            deduped.append(session)
        else:
            winner = by_fp[key]
            merged = winner.setdefault("merged_sessions", [])
            merged.append(
                {
                    "provider": session.get("provider"),
                    "provider_label": session.get("provider_label"),
                    "source_id": session.get("source_id"),
                    "conversation_id": session.get("conversation_id"),
                    "last_active_at": session.get("last_active_at"),
                }
            )
            deduped_count += 1
    return deduped, deduped_count


def _entry_summary(entry: dict, max_len: int = 120) -> str:
    raw = entry.get("content")
    text = raw if isinstance(raw, str) else ""
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict) and isinstance(parsed.get("summary"), str) and parsed["summary"].strip():
            text = parsed["summary"].strip()
    except (ValueError, TypeError):
        pass
    summary = _compact_snippet(text, max_len)
    if summary:
        return summary
    return _compact_snippet(entry.get("title"), max_len) or "（已脱敏摘要）"


def _discovery_roots_present(entry: dict) -> list[str]:
    candidates: list[str] = []
    for key in ("session_root", "brain_root", "conversations_root", "sessions_root"):
        val = entry.get(key)
        if isinstance(val, str) and val.strip():
            candidates.append(val.strip())
    present: list[str] = []
    for raw in candidates:
        try:
            p = Path(raw)
            if p.is_absolute() and p.is_dir():
                present.append(str(p))
        except OSError:
            continue
    return present


def _load_config_payload(config_path: Path) -> dict:
    try:
        data = json.loads(config_path.read_bytes().decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        raise ServiceError("CONFIG_INVALID", "授权配置缺失、不可读或无效") from exc
    require(isinstance(data, dict) and isinstance(data.get("sources"), list), "CONFIG_INVALID", "授权配置须包含 sources 数组")
    return data


def _authorized_binding_specs(config_data: dict, service_project: str | None) -> tuple[set[tuple[str, str, str | None]], dict[tuple[str, str, str | None], str | None], list[dict]]:
    """Build authorized (provider, source_id, project_id) scope directly from config without disk rescan."""
    allowed_keys: set[tuple[str, str, str | None]] = set()
    pinned_cid: dict[tuple[str, str, str | None], str | None] = {}
    for row in config_data.get("sources") or []:
        if not isinstance(row, dict):
            continue
        provider, sid, pid = row.get("provider"), row.get("source_id"), row.get("project_id")
        if provider == "dot" or not isinstance(provider, str) or not isinstance(sid, str):
            continue
        if service_project is not None and pid != service_project:
            continue
        key = (provider, sid, pid)
        allowed_keys.add(key)
        pinned_cid[key] = row.get("conversation_id") if isinstance(row.get("conversation_id"), str) else None
    discovery_rows = [
        row for row in (config_data.get("discovery") or [])
        if isinstance(row, dict) and row.get("enabled", True) is not False
    ]
    for row in discovery_rows:
        provider, sid, pid = row.get("provider"), row.get("source_id"), row.get("project_id")
        if provider == "dot" or not isinstance(provider, str) or not isinstance(sid, str):
            continue
        if service_project is not None and pid != service_project:
            continue
        allowed_keys.add((provider, sid, pid))
    return allowed_keys, pinned_cid, discovery_rows


def _is_source_prefix_allowed(provider: str, source_id: str, project_id: str | None, allowed_keys: set[tuple[str, str, str | None]]) -> bool:
    if (provider, source_id, project_id) in allowed_keys:
        return True
    # Auto-discovered bindings use source_id formatted as "<discovery_source_id>__..." or "<discovery_source_id>:<...>" or "<discovery_source_id>-..."
    for p, sid, pid in allowed_keys:
        if p == provider and pid == project_id and (
            source_id == sid
            or source_id.startswith(sid + "-")
            or source_id.startswith(sid + "_")
            or source_id.startswith(sid + ":")
            or source_id.startswith(sid + "/")
        ):
            return True
    return False


def _scan_active_clients_and_sessions(
    *,
    config_path: Path,
    db,
    access,
    service_project: str | None,
    recent_limit: int,
    recent_window: int = 8000,
) -> tuple[list[dict], dict[str, dict]]:
    """Scan local dynamic clients and recent cross-client sessions (non-Dot, fast, no disk rescan)."""
    config_data = _load_config_payload(config_path)
    allowed_keys, pinned_cid, discovery_rows = _authorized_binding_specs(config_data, service_project)

    # 1) Authorized non-Dot binding map from archive.sqlite3 filtered by config scope & service_project
    rule_by_binding: dict[str, dict] = {}
    for b in db.execute("SELECT id, provider, source_id, project_id FROM bindings WHERE provider != 'dot'").fetchall():
        provider, sid, pid = b["provider"], b["source_id"], b["project_id"]
        if service_project is not None and pid != service_project:
            continue
        if not _is_source_prefix_allowed(provider, sid, pid, allowed_keys):
            continue
        rule_by_binding[b["id"]] = {
            "binding": b["id"],
            "provider": provider,
            "source_id": sid,
            "project_id": pid,
            "conversation_id": pinned_cid.get((provider, sid, pid)),
        }

    # 2) Fast PRIMARY KEY descending window scan (avoids full-table timestamp sort)
    recent_rows = db.execute(
        """
        SELECT r.binding, r.conversation_id, MAX(r.id) AS last_rev_id, MAX(r.timestamp) AS last_ts
        FROM (
            SELECT id, binding, conversation_id, timestamp, role, is_head
            FROM revisions
            ORDER BY id DESC
            LIMIT ?
        ) r
        WHERE r.is_head = 1 AND r.role != 'unknown'
        GROUP BY r.binding, r.conversation_id
        ORDER BY last_rev_id DESC
        """,
        (recent_window,),
    ).fetchall()

    now_utc = datetime.now(timezone.utc)
    cutoff_30d = now_utc - timedelta(days=30)
    provider_stats: dict[str, dict[str, Any]] = {}
    picked_by_project: dict[str, list[dict]] = {}

    for row in recent_rows:
        binding = row["binding"]
        rule = rule_by_binding.get(binding)
        if rule is None:
            continue
        cid = row["conversation_id"]
        if not isinstance(cid, str) or not cid:
            continue
        if rule.get("conversation_id") is not None and rule["conversation_id"] != cid:
            continue
        if access.denied(rule, cid):
            continue
        provider = rule["provider"]
        if provider == "dot":
            continue
        ts_raw = row["last_ts"]
        ts_dt = _parse_iso_dt(ts_raw)
        if provider in DYNAMIC_CLIENT_PROVIDERS:
            stat = provider_stats.setdefault(
                provider, {"recent_30d_conversations": 0, "last_active_dt": None, "last_active_at": None}
            )
            if ts_dt is not None and ts_dt >= cutoff_30d:
                stat["recent_30d_conversations"] += 1
            if ts_dt is not None and (stat["last_active_dt"] is None or ts_dt > stat["last_active_dt"]):
                stat["last_active_dt"] = ts_dt
                stat["last_active_at"] = ts_dt.isoformat()

        pid = rule.get("project_id") or "unassigned"
        bucket = picked_by_project.setdefault(pid, [])
        if len(bucket) < recent_limit:
            bucket.append(
                {
                    "rule": rule,
                    "binding": binding,
                    "conversation_id": cid,
                    "last_rev_id": int(row["last_rev_id"] or 0),
                    "last_ts": ts_raw,
                }
            )

    # 3) Tail-only read for selected top sessions (uses revision_ranges index)
    archive_by_project: dict[str, dict] = {}
    for pid, items in picked_by_project.items():
        sessions: list[dict] = []
        key_paths: list[str] = []
        seen_paths: set[str] = set()
        providers_seen: list[str] = []
        for item in items:
            conv = db.execute(
                "SELECT title FROM conversations WHERE binding = ? AND conversation_id = ?",
                (item["binding"], item["conversation_id"]),
            ).fetchone()
            tail = db.execute(
                """
                SELECT role, timestamp, seq, content
                FROM revisions
                WHERE binding = ? AND conversation_id = ? AND is_head = 1 AND role != 'unknown'
                ORDER BY seq DESC
                LIMIT 8
                """,
                (item["binding"], item["conversation_id"]),
            ).fetchall()
            latest_dt = _parse_iso_dt(item["last_ts"])
            snippet = ""
            for rev in tail:
                rev_dt = _parse_iso_dt(rev["timestamp"])
                if rev_dt is not None and (latest_dt is None or rev_dt > latest_dt):
                    latest_dt = rev_dt
                body = rev["content"] if isinstance(rev["content"], str) else ""
                if not snippet:
                    cand = _compact_snippet(body, 140)
                    if cand:
                        snippet = cand
                if not _is_sensitive_text(body):
                    for p in _extract_safe_paths(body, 5):
                        pk = p.lower()
                        if pk not in seen_paths and len(key_paths) < 5:
                            seen_paths.add(pk)
                            key_paths.append(p)
            raw_title = _compact_snippet(conv["title"] if conv else "", 90)
            readable_title = (
                raw_title
                if (raw_title and not _UUID_RE.fullmatch(raw_title))
                else (_compact_snippet(snippet, 60) or item["conversation_id"])
            )
            provider = item["rule"]["provider"]
            label = PROVIDER_LABELS.get(provider, provider)
            if label not in providers_seen:
                providers_seen.append(label)
            sessions.append(
                {
                    "provider": provider,
                    "provider_label": label,
                    "source_id": item["rule"]["source_id"],
                    "conversation_id": item["conversation_id"],
                    "title": readable_title,
                    "summary": snippet or readable_title,
                    "last_active_at": latest_dt.isoformat() if latest_dt else None,
                    "_sort_ts": latest_dt.timestamp() if latest_dt else 0.0,
                }
            )
        sessions.sort(key=lambda x: x["_sort_ts"], reverse=True)
        latest_at = sessions[0]["last_active_at"] if sessions else None
        for s in sessions:
            s.pop("_sort_ts", None)
        sessions, archive_deduped = _dedupe_recent_sessions(sessions)
        archive_by_project[pid] = {
            "archive_project_id": pid,
            "providers": providers_seen,
            "last_active_at": latest_at,
            "recent_sessions": sessions,
            "key_paths": key_paths,
            "deduped_count": archive_deduped,
        }

    # 4) Build dynamic active_clients strictly from config.discovery (never static dot/chatgpt exports)
    active_clients: list[dict] = []
    seen_providers: set[str] = set()
    for entry in discovery_rows:
        provider = entry.get("provider")
        if not isinstance(provider, str) or provider not in DYNAMIC_CLIENT_PROVIDERS:
            continue
        if provider in seen_providers:
            continue
        roots = _discovery_roots_present(entry)
        if not roots:
            continue
        seen_providers.add(provider)
        stat = provider_stats.get(provider) or {}
        active_clients.append(
            {
                "provider": provider,
                "label": PROVIDER_LABELS.get(provider, provider),
                "source_id": entry.get("source_id"),
                "local_roots_present": len(roots),
                "recent_30d_conversations": int(stat.get("recent_30d_conversations", 0)),
                "last_active_at": stat.get("last_active_at"),
            }
        )
    active_clients.sort(
        key=lambda c: (_parse_iso_dt(c.get("last_active_at")) or datetime.min.replace(tzinfo=timezone.utc)),
        reverse=True,
    )
    return active_clients, archive_by_project


def _count_pending_proposals(proposal_queue_dir: str | None) -> dict[str, int]:
    counts: dict[str, int] = {}
    if not isinstance(proposal_queue_dir, str) or not proposal_queue_dir.strip():
        return counts
    folder = Path(proposal_queue_dir)
    if not folder.is_dir():
        return counts
    try:
        files = list(folder.iterdir())
    except OSError:
        return counts
    for path in files:
        if not path.is_file() or not path.name.startswith("prop-") or path.suffix.lower() != ".json":
            continue
        try:
            payload = json.loads(path.read_bytes().decode("utf-8"))
        except (OSError, UnicodeDecodeError, ValueError):
            continue
        pid = payload.get("projectId") or payload.get("project_id")
        if isinstance(pid, str) and pid.strip():
            counts[pid.strip()] = counts.get(pid.strip(), 0) + 1
    return counts


def _build_memory_projects(memory_config: dict | None, access) -> tuple[dict[str, dict], list[str]]:
    if memory_config is None:
        return {}, []
    raw_entries, allowed_set = memory._load_raw_memory_entries(memory_config)
    auth_entries, allowed_projects = memory._authoritative_entries(memory_config, access)
    queue_counts = _count_pending_proposals(memory_config.get("proposal_queue_dir"))

    candidate_counts: dict[str, int] = {}
    for entry in raw_entries:
        if not isinstance(entry, dict):
            continue
        pid = entry.get("projectId")
        if pid in allowed_set and entry.get("status") == "candidate":
            candidate_counts[pid] = candidate_counts.get(pid, 0) + 1

    grouped: dict[str, list[dict]] = {pid: [] for pid in allowed_projects}
    for entry in auth_entries:
        if entry.get("verification") == "Refuted":
            continue
        pid = entry.get("projectId")
        if pid in grouped:
            grouped[pid].append(entry)

    result: dict[str, dict] = {}
    for pid in allowed_projects:
        raw_rows = grouped.get(pid, [])
        deduped_groups, project_deduped = _dedupe_project_entries(raw_rows)
        rows = [winner for winner, _ in deduped_groups]

        # Conflict detection: same (layer, kind, title) with distinct content after dedup
        topic_contents: dict[tuple, set[str]] = {}
        for e in rows:
            key = (e.get("layer"), e.get("kind") or e.get("type"), str(e.get("title") or "").strip())
            if key[2]:
                topic_contents.setdefault(key, set()).add(memory.text_fingerprint(_entry_dedup_text(e)))
        conflicts = sum(len(vals) for vals in topic_contents.values() if len(vals) > 1)

        def _handoff_item(entry: dict, duplicates: list[dict]) -> dict:
            item: dict[str, Any] = {
                "id": entry.get("id"),
                "anchor": _entry_anchor(entry),
                "summary": _entry_summary(entry, 120),
                "updated_at": entry.get("updatedAt") or entry.get("createdAt"),
            }
            citation = _handoff_citation(entry)
            if citation.get("source") is not None:
                item["source"] = citation["source"]
            if citation.get("evidence_hint") is not None:
                item["evidence_hint"] = citation["evidence_hint"]
            if duplicates:
                item["deduped_ids"] = [
                    d.get("id") for d in duplicates if isinstance(d.get("id"), str) and d.get("id")
                ]
                item["merged_anchors"] = [_entry_anchor(d) for d in duplicates]
                item["merged_sources"] = [_handoff_citation(d) for d in duplicates]
            return item

        decisions = [
            _handoff_item(e, dups)
            for e, dups in deduped_groups
            if e.get("layer") == "M3"
        ][:3]
        active_tasks = [
            _handoff_item(e, dups)
            for e, dups in deduped_groups
            if e.get("layer") == "M1"
        ][:4]

        key_paths: list[str] = []
        seen_paths: set[str] = set()
        for e in rows:
            blob = f"{e.get('title') or ''}\n{e.get('content') or ''}"
            if _is_sensitive_text(blob):
                continue
            for p in _extract_safe_paths(blob, 5):
                pk = p.lower()
                if pk not in seen_paths and len(key_paths) < 5:
                    seen_paths.add(pk)
                    key_paths.append(p)
            if len(key_paths) >= 5:
                break

        latest_entry = (
            max(rows, key=lambda e: int(e.get("updatedAt") or e.get("createdAt") or 0))
            if rows
            else None
        )
        project_merged_sources = [
            {
                "winner_id": winner.get("id"),
                "winner_anchor": _entry_anchor(winner),
                "deduped_ids": [
                    d.get("id") for d in dups if isinstance(d.get("id"), str) and d.get("id")
                ],
                "merged_anchors": [_entry_anchor(d) for d in dups],
                "merged_sources": [_handoff_citation(d) for d in dups],
            }
            for winner, dups in deduped_groups
            if dups
        ]
        project_obj: dict[str, Any] = {
            "project_id": pid,
            "active_memory_count": len(rows),
            "deduped_count": project_deduped,
            "last_memory_updated_at": (
                datetime.fromtimestamp((latest_entry.get("updatedAt") or 0) / 1000.0, tz=timezone.utc).isoformat()
                if latest_entry and isinstance(latest_entry.get("updatedAt"), int) and latest_entry["updatedAt"] > 0
                else None
            ),
            "latest_memory_summary": _entry_summary(latest_entry, 120) if latest_entry else None,
            "decisions": decisions,
            "active_tasks": active_tasks,
            "conflicts": conflicts,
            "pending_candidates": candidate_counts.get(pid, 0) + queue_counts.get(pid, 0),
            "key_paths": key_paths,
        }
        if project_merged_sources:
            project_obj["merged_sources"] = project_merged_sources
        result[pid] = project_obj
    return result, allowed_projects


def _collect_cross_project_items(projects: list[dict]) -> tuple[list[dict], list[dict], int]:
    """Deduplicate decisions and active_tasks across projects while preserving all anchors."""
    cross_deduped = 0

    def _merge(kind_key: str, per_project_cap: int) -> list[dict]:
        nonlocal cross_deduped
        merged: list[dict] = []
        by_fp: dict[str, dict] = {}
        for proj in projects:
            for item in proj.get(kind_key, [])[:per_project_cap]:
                fp = memory.text_fingerprint(str(item.get("summary") or ""))
                anchors = [item["anchor"], *item.get("merged_anchors", [])]
                updated_at = int(item.get("updated_at") or 0)
                if fp not in by_fp:
                    rec = {
                        "project_id": proj["project_id"],
                        "summary": item["summary"],
                        "updated_at": updated_at,
                        "anchors": list(dict.fromkeys(anchors)),
                    }
                    by_fp[fp] = rec
                    merged.append(rec)
                else:
                    existing = by_fp[fp]
                    if updated_at > existing["updated_at"]:
                        existing["project_id"] = proj["project_id"]
                        existing["summary"] = item["summary"]
                        existing["updated_at"] = updated_at
                        existing["anchors"] = list(dict.fromkeys([*anchors, *existing["anchors"]]))
                    else:
                        for anc in anchors:
                            if anc not in existing["anchors"]:
                                existing["anchors"].append(anc)
                    cross_deduped += 1
        return merged

    return _merge("decisions", 2), _merge("active_tasks", 2), cross_deduped


def format_neutral_handoff_markdown(
    *,
    scope_label: str,
    active_clients: list[dict],
    projects: list[dict],
    archive_groups: list[dict],
    merged_decisions: list[dict] | None = None,
    merged_tasks: list[dict] | None = None,
) -> str:
    """Build a compact, target-neutral cross-client Markdown handoff block."""
    lines = [f"## 跨端项目交接｜{scope_label}"]
    client_labels = [c["label"] for c in active_clients]
    lines.append(f"- 本机活跃端：{' / '.join(client_labels) if client_labels else '未检测到本地活跃端'}")

    top_session = None
    for grp in archive_groups:
        if grp.get("recent_sessions"):
            top_session = grp["recent_sessions"][0]
            break
    if top_session:
        lines.append(
            f"- 当前停驻：[{top_session['provider_label']}] {top_session['title']}"
            f"（{_format_ts(top_session.get('last_active_at'))}）"
        )
    elif projects and projects[0].get("latest_memory_summary"):
        lines.append(f"- 当前停驻：[权威记忆] {projects[0]['latest_memory_summary']}")
    else:
        lines.append("- 当前停驻：暂无跨端会话记录")

    if merged_decisions is None or merged_tasks is None:
        merged_decisions, merged_tasks, _ = _collect_cross_project_items(projects)

    all_decisions = [
        f"{d['summary']} {' '.join(d['anchors'])}"
        for d in merged_decisions
    ]
    all_paths: list[str] = []
    seen_paths: set[str] = set()
    all_blockers: list[str] = []
    next_steps: list[str] = []

    for t in merged_tasks:
        all_blockers.append(f"进行中（{t['project_id']}）：{t['summary']} {' '.join(t['anchors'])}")
        if len(next_steps) < 2:
            next_steps.append(f"继续闭环（{t['project_id']}）：{t['summary']}")

    for proj in projects:
        for p in proj.get("key_paths", []):
            if p.lower() not in seen_paths and len(all_paths) < 4:
                seen_paths.add(p.lower())
                all_paths.append(p)
        if proj.get("conflicts", 0) > 0:
            all_blockers.append(f"记忆冲突未决（{proj['project_id']}）：{proj['conflicts']} 条")
        if proj.get("pending_candidates", 0) > 0:
            all_blockers.append(f"待审核记忆提案（{proj['project_id']}）：{proj['pending_candidates']} 条")

    for grp in archive_groups:
        for p in grp.get("key_paths", []):
            if p.lower() not in seen_paths and len(all_paths) < 4:
                seen_paths.add(p.lower())
                all_paths.append(p)

    if all_decisions:
        lines.append(f"- 现行决议：{'；'.join(all_decisions[:2])}")
    if all_paths:
        lines.append("### 关键路径")
        for p in all_paths[:4]:
            lines.append(f"- `{p}`")
    if all_blockers:
        lines.append("### 待拍板 / 阻塞")
        for b in all_blockers[:4]:
            lines.append(f"- {b}")
    lines.append("### 下一步")
    if next_steps:
        for idx, step in enumerate(next_steps[:2], 1):
            lines.append(f"{idx}. {step}")
    else:
        lines.append("1. 基于上述停驻点与关键路径继续推进当前主线。")
    lines.append("> 来源：hanlin-service 本地只读快照（仅 Active+Approved 记忆与非 Dot 跨端归档，零模型调用）。")
    return "\n".join(lines)


def build_project_handoff(
    *,
    config_path: Path,
    db,
    access,
    service_project: str | None = None,
    memory_config: dict | None,
    args: dict,
) -> dict:
    project_id = args.get("project_id")
    recent_limit = args.get("recent_limit", 5)
    include_markdown = args.get("include_markdown", True)
    require(
        type(recent_limit) is int and 1 <= recent_limit <= 10,
        "INVALID_ARGUMENT",
        "recent_limit 必须是 1 至 10 的整数",
    )
    require(
        type(include_markdown) is bool,
        "INVALID_ARGUMENT",
        "include_markdown 必须是布尔值",
    )

    active_clients, archive_by_project = _scan_active_clients_and_sessions(
        config_path=config_path,
        db=db,
        access=access,
        service_project=service_project,
        recent_limit=recent_limit,
    )
    mem_by_project, allowed_mem_projects = _build_memory_projects(memory_config, access)

    authorized_scope = set(allowed_mem_projects) | set(archive_by_project.keys())
    if project_id is not None:
        require(
            project_id in authorized_scope,
            "ACCESS_DENIED",
            "请求的项目不在当前记忆或跨端归档授权范围内",
        )
        selected_projects = [mem_by_project[project_id]] if project_id in mem_by_project else []
        if project_id in archive_by_project:
            selected_archives = [archive_by_project[project_id]]
        else:
            # Do not misattribute a differently-named archive pool; expose it clearly as workspace-level cross-client context.
            selected_archives = list(archive_by_project.values())
        scope_label = project_id
    else:
        selected_projects = list(mem_by_project.values())
        selected_archives = list(archive_by_project.values())
        scope_label = "全项目总览"

    merged_decisions, merged_tasks, cross_deduped = _collect_cross_project_items(selected_projects)
    memory_deduped = sum(int(p.get("deduped_count", 0)) for p in selected_projects)
    archive_deduped = sum(int(g.get("deduped_count", 0)) for g in selected_archives)
    total_deduped = memory_deduped + archive_deduped + cross_deduped

    result: dict[str, Any] = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "scope": project_id or "all",
        "authority": "readonly_approved_and_non_dot_archive",
        "deduped_count": total_deduped,
        "dedup_breakdown": {
            "memories": memory_deduped,
            "archive_sessions": archive_deduped,
            "cross_project_items": cross_deduped,
        },
        "active_clients": active_clients,
        "projects": selected_projects,
        "archive_activity": selected_archives,
    }
    if include_markdown:
        result["handoff_markdown"] = format_neutral_handoff_markdown(
            scope_label=scope_label,
            active_clients=active_clients,
            projects=selected_projects,
            archive_groups=selected_archives,
            merged_decisions=merged_decisions,
            merged_tasks=merged_tasks,
        )
    return result
