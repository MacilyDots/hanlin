"""Authoritative read-only memory projection and isolated pending proposal queue.

This module never acquires the dsh-hanlin writer lock and never modifies
memory.json. External agents read only user-approved active memories within the
explicitly authorized project allowlist (filtered by the verified revocation
ledger) and can only submit proposals into an isolated pending queue directory.
"""

from __future__ import annotations

import json
from pathlib import Path
import re
import unicodedata
from uuid import uuid4

from . import query
from .adapters import clean, registered_providers
from .vault import IDENTIFIER, ServiceError, atomic_json, digest, encode, now, require


MEMORY_VERSION = 1
MEMORY_LAYERS = ("M0", "M1", "M2", "M3", "M4")
MEMORY_KINDS = ("Claim", "Fact", "Hypothesis", "Decision", "Verdict", "Rule")
LAYER_PRIORITY = {"M4": 4, "M3": 3, "M2": 2, "M1": 1, "M0": 0}
MAX_TITLE_CHARS = 160
MAX_CONTENT_CHARS = 2000
MAX_RATIONALE_CHARS = 500
MAX_AGENT_NAME_CHARS = 64
PROPOSAL_ID_PREFIX = "prop-"
_SPLIT_RE = re.compile(r"[^\w\u4e00-\u9fff-]+", re.UNICODE)
_WHITESPACE_RE = re.compile(r"\s+")
_CJK_SPACE_RE = re.compile(r"(?<=[\u4e00-\u9fff])\s+|\s+(?=[\u4e00-\u9fff])")
_CONFIG_KEYS = {"path", "allowed_projects", "proposal_queue_dir"}


def layer_allows_kind(layer: str, kind: str) -> bool:
    if layer not in MEMORY_LAYERS or kind not in MEMORY_KINDS:
        return False
    if layer == "M0":
        return kind in ("Fact", "Claim")
    if layer == "M4":
        return kind == "Rule"
    if layer == "M3":
        return kind != "Rule"
    return True


def validate_memory_store_config(raw: object) -> dict | None:
    if raw is None:
        return None
    require(
        isinstance(raw, dict) and set(raw) <= _CONFIG_KEYS,
        "CONFIG_INVALID",
        "memory_store 配置必须是仅含受支持字段的对象",
    )
    path_raw = raw.get("path")
    require(
        isinstance(path_raw, str)
        and 0 < len(path_raw) < 32768
        and "\0" not in path_raw
        and Path(path_raw).is_absolute(),
        "CONFIG_INVALID",
        "memory_store.path 必须是绝对路径",
    )
    projects_raw = raw.get("allowed_projects")
    require(
        isinstance(projects_raw, list) and len(projects_raw) > 0,
        "CONFIG_INVALID",
        "memory_store.allowed_projects 必须是非空项目列表",
    )
    allowed_projects: list[str] = []
    seen: set[str] = set()
    for item in projects_raw:
        require(
            isinstance(item, str) and bool(IDENTIFIER.fullmatch(item)),
            "CONFIG_INVALID",
            "memory_store.allowed_projects 包含无效项目标识",
        )
        if item not in seen:
            seen.add(item)
            allowed_projects.append(item)
    queue_raw = raw.get("proposal_queue_dir")
    if queue_raw is not None:
        require(
            isinstance(queue_raw, str)
            and 0 < len(queue_raw) < 32768
            and "\0" not in queue_raw
            and Path(queue_raw).is_absolute(),
            "CONFIG_INVALID",
            "memory_store.proposal_queue_dir 必须是绝对路径",
        )
    return {
        "path": path_raw,
        "allowed_projects": allowed_projects,
        "proposal_queue_dir": queue_raw,
    }


def _safe_clean(value: object, counts: dict[str, int] | None = None) -> object:
    if isinstance(value, str):
        cleaned, redactions = clean(value)
        if counts is not None:
            for key, count in redactions.items():
                counts[key] = counts.get(key, 0) + count
        return cleaned
    if isinstance(value, list):
        return [_safe_clean(item, counts) for item in value]
    if isinstance(value, dict):
        return {str(k): _safe_clean(v, counts) for k, v in value.items()}
    return value


def _normalize_text(text: str) -> str:
    return _WHITESPACE_RE.sub(" ", text.strip()).lower()


def text_fingerprint(text: str) -> str:
    """Zero-LLM deterministic fingerprint normalizing whitespace and punctuation."""
    normalized = unicodedata.normalize("NFKC", str(text or "")).casefold()
    chars = [" " if (ch.isspace() or unicodedata.category(ch).startswith("P")) else ch for ch in normalized]
    collapsed = _WHITESPACE_RE.sub(" ", "".join(chars)).strip()
    collapsed = _CJK_SPACE_RE.sub("", collapsed)
    if not collapsed:
        collapsed = _WHITESPACE_RE.sub(" ", normalized).strip()
    return digest(collapsed)


def _source_citation(entry: dict) -> dict:
    provider, source_id, session_id = _parse_source_identity(entry)
    source = _safe_clean(entry.get("source"), {}) if isinstance(entry.get("source"), dict) else None
    hint = (
        {"provider": provider, "source_id": source_id, "conversation_id": session_id}
        if provider and session_id
        else None
    )
    return {
        "memory_id": entry.get("id"),
        "logical_id": entry.get("logicalId"),
        "project_id": entry.get("projectId"),
        "layer": entry.get("layer"),
        "kind": entry.get("kind") or entry.get("type"),
        "session_id": session_id,
        "source": source,
        "evidence_hint": hint,
        "updated_at": entry.get("updatedAt"),
    }


def _entry_fingerprint(projected: dict) -> str:
    basis = str(projected.get("content") or "").strip() or str(projected.get("title") or "").strip()
    return text_fingerprint(basis)


def _merge_deduped_projection(winner: dict, duplicates: list[dict]) -> dict:
    if not duplicates:
        return winner
    deduped_ids: list[str] = []
    merged_sources: list[dict] = []
    for dup_entry in duplicates:
        dup_id = dup_entry.get("id")
        if isinstance(dup_id, str) and dup_id:
            deduped_ids.append(dup_id)
        merged_sources.append(_source_citation(dup_entry))
    winner["deduped_ids"] = deduped_ids
    winner["merged_sources"] = merged_sources
    return winner


def _dedupe_entries(entries: list[dict]) -> tuple[list[tuple[dict, dict, list[dict]]], int]:
    """Deduplicate authorized entries by normalized content fingerprint.

    Always retains the highest-priority / newest approved entry per fingerprint
    and collects all collapsed entries so no source citation is silently dropped.
    """
    ordered = sorted(entries, key=_sort_key)
    groups: dict[str, tuple[dict, dict, list[dict]]] = {}
    order_keys: list[str] = []
    deduped_count = 0
    for entry in ordered:
        projected = _project_entry(entry)
        fp = _entry_fingerprint(projected)
        if fp not in groups:
            groups[fp] = (entry, projected, [])
            order_keys.append(fp)
        else:
            groups[fp][2].append(entry)
            deduped_count += 1
    return [groups[fp] for fp in order_keys], deduped_count


def _bound_memory_page(items: list[dict]) -> tuple[list[dict], bool]:
    """Ensure compact list/search memory responses stay bounded even on oversized legacy rows."""
    truncated = False
    bounded: list[dict] = []
    for item in items:
        content = item.get("content")
        if isinstance(content, str) and (
            len(content) > query.DEFAULT_CONTENT_MAX_CHARS
            or len(content.encode("utf-8")) > query.DEFAULT_CONTENT_MAX_BYTES
        ):
            sliced = query.slice_bounded_text(content, offset=0, max_chars=query.DEFAULT_CONTENT_MAX_CHARS)
            query._apply_content_slice(item, sliced)
            if sliced["truncated"]:
                truncated = True
        bounded.append(item)
    return bounded, truncated


def _parse_source_identity(entry: dict) -> tuple[str | None, str | None, str | None]:
    source = entry.get("source") if isinstance(entry.get("source"), dict) else {}
    ref = source.get("ref")
    provider = None
    source_id = None
    if isinstance(ref, str) and "/" in ref:
        parts = [part for part in ref.split("/") if part]
        if len(parts) >= 2 and parts[1] in registered_providers():
            provider = parts[1]
            if len(parts) >= 3:
                source_id = parts[2]
        elif parts and parts[0] in registered_providers():
            provider = parts[0]
            if len(parts) >= 2:
                source_id = parts[1]
    session_id = entry.get("sessionId")
    if not isinstance(session_id, str) or not session_id:
        candidate = source.get("sessionId")
        session_id = candidate if isinstance(candidate, str) and candidate else None
    return provider, source_id, session_id


def _is_revoked(entry: dict, denials: list[dict]) -> bool:
    if not denials:
        return False
    provider, source_id, session_id = _parse_source_identity(entry)
    project_id = entry.get("projectId")
    for denial in denials:
        if denial["project"] is not None and denial["project"] != project_id:
            continue
        if provider is not None and denial["provider"] != provider:
            continue
        if provider is None:
            # Without a provider tag on the memory entry, match conversation_id
            # conservatively so a revoked session never leaks via memory.
            if denial["conversation_id"] is None or session_id != denial["conversation_id"]:
                continue
            return True
        if denial["source_id"] is not None and denial["source_id"] != source_id:
            continue
        if denial["conversation_id"] is not None and denial["conversation_id"] != session_id:
            continue
        return True
    return False


def _load_raw_memory_entries(memory_config: dict | None) -> tuple[list[dict], set[str]]:
    require(
        memory_config is not None,
        "MEMORY_NOT_CONFIGURED",
        "当前服务未配置 memory_store，无法访问记忆库",
    )
    path = Path(memory_config["path"])
    try:
        resolved = path.resolve(strict=True)
    except OSError as exc:
        raise ServiceError("MEMORY_UNAVAILABLE", "记忆库文件不存在或不可读") from exc
    require(resolved.is_file(), "MEMORY_UNAVAILABLE", "记忆库路径不是普通文件")
    try:
        payload = json.loads(resolved.read_bytes().decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        raise ServiceError("MEMORY_UNAVAILABLE", "记忆库不可读取或 JSON 格式损坏") from exc
    require(
        isinstance(payload, dict)
        and payload.get("version") == MEMORY_VERSION
        and isinstance(payload.get("entries"), list),
        "MEMORY_UNAVAILABLE",
        "记忆库版本或结构无效",
    )
    return payload["entries"], set(memory_config["allowed_projects"])


def _project_entry(entry: dict, *, include_evidence_hint: bool = False) -> dict:
    redactions: dict[str, int] = {}
    title = _safe_clean(str(entry.get("title") or ""), redactions)
    content = _safe_clean(str(entry.get("content") or ""), redactions)
    source = _safe_clean(entry.get("source"), redactions) if isinstance(entry.get("source"), dict) else None
    provider, source_id, session_id = _parse_source_identity(entry)
    result = {
        "id": entry.get("id"),
        "logical_id": entry.get("logicalId"),
        "project_id": entry.get("projectId"),
        "layer": entry.get("layer"),
        "kind": entry.get("kind") or entry.get("type"),
        "title": title,
        "content": content,
        "scope": entry.get("scope", "project"),
        "status": entry.get("status"),
        "approval": entry.get("approval"),
        "verification": entry.get("verification") or entry.get("verified"),
        "locked": bool(entry.get("locked", False)),
        "version": entry.get("version", 1),
        "session_id": session_id,
        "source": source,
        "created_at": entry.get("createdAt"),
        "updated_at": entry.get("updatedAt"),
        "valid_at": entry.get("validAt"),
        "redactions": redactions,
    }
    if include_evidence_hint:
        hint = None
        if provider and session_id:
            hint = {
                "provider": provider,
                "source_id": source_id,
                "conversation_id": session_id,
            }
        result["evidence_hint"] = hint
    return result


def _authoritative_entries(memory_config: dict | None, access) -> tuple[list[dict], list[str]]:
    raw_entries, allowed_set = _load_raw_memory_entries(memory_config)
    items: list[dict] = []
    for entry in raw_entries:
        if not isinstance(entry, dict):
            continue
        if entry.get("status") != "active":
            continue
        if entry.get("lifecycle", "Active") != "Active":
            continue
        if entry.get("approval") != "Approved" or entry.get("approvedBy") != "user":
            continue
        if entry.get("projectId") not in allowed_set:
            continue
        if _is_revoked(entry, access.denials):
            continue
        items.append(entry)
    return items, list(memory_config["allowed_projects"])


def _validate_filter_args(args: dict, allowed_projects: list[str]) -> tuple[str | None, str | None, str | None, int, int]:
    project_id = args.get("project_id")
    if project_id is not None:
        require(
            project_id in allowed_projects,
            "ACCESS_DENIED",
            "请求的项目不在记忆授权范围内",
        )
    layer = args.get("layer")
    if layer is not None:
        require(layer in MEMORY_LAYERS, "INVALID_ARGUMENT", "layer 必须为 M0 至 M4")
    kind = args.get("kind")
    if kind is not None:
        require(kind in MEMORY_KINDS, "INVALID_ARGUMENT", "kind 不在受支持类型列表内")
    offset = args.get("offset", 0)
    limit = args.get("limit", 25)
    require(
        type(offset) is int and offset >= 0 and type(limit) is int and 1 <= limit <= 200,
        "INVALID_ARGUMENT",
        "offset 须非负且 limit 须为 1 至 200",
    )
    return project_id, layer, kind, offset, limit


def _sort_key(entry: dict) -> tuple:
    layer = str(entry.get("layer") or "M0")
    locked = 1 if entry.get("locked") else 0
    updated = entry.get("updatedAt") if isinstance(entry.get("updatedAt"), int) else 0
    return (-LAYER_PRIORITY.get(layer, 0), -locked, -updated, str(entry.get("id") or ""))


def list_memories(memory_config: dict | None, access, args: dict) -> dict:
    entries, allowed_projects = _authoritative_entries(memory_config, access)
    project_id, layer, kind, offset, limit = _validate_filter_args(args, allowed_projects)
    filtered = [
        entry
        for entry in entries
        if (project_id is None or entry.get("projectId") == project_id)
        and (layer is None or entry.get("layer") == layer)
        and (kind is None or (entry.get("kind") or entry.get("type")) == kind)
    ]
    deduped_groups, deduped_count = _dedupe_entries(filtered)
    projected_items = [
        _merge_deduped_projection(projected, duplicates)
        for _, projected, duplicates in deduped_groups[offset : offset + limit]
    ]
    page_items, truncated = _bound_memory_page(projected_items)
    result = {
        "total": len(deduped_groups),
        "offset": offset,
        "limit": limit,
        "deduped_count": deduped_count,
        "allowed_projects": allowed_projects,
        "authority": "approved_active_only",
        "items": page_items,
    }
    if truncated:
        result["truncated"] = True
    return result


def _score_entry(projected: dict, raw_query: str, tokens: list[str]) -> float:
    title = str(projected.get("title") or "").lower()
    content = str(projected.get("content") or "").lower()
    needle = raw_query.strip().lower()
    score = 0.0
    if needle in title:
        score += 12.0
    if needle in content:
        score += 8.0
    if tokens:
        matched = 0
        for token in tokens:
            in_title = token in title
            in_content = token in content
            if in_title or in_content:
                matched += 1
                score += (3.0 if in_title else 0.0) + (1.5 if in_content else 0.0)
        if score == 0.0 and matched == 0:
            return 0.0
        # Require exact phrase hit or at least half of query terms matched.
        if needle not in title and needle not in content and matched * 2 < len(tokens):
            return 0.0
        if matched == len(tokens):
            score += 4.0
    return round(score, 3)


def search_memories(memory_config: dict | None, access, args: dict) -> dict:
    entries, allowed_projects = _authoritative_entries(memory_config, access)
    term = args.get("query")
    require(
        isinstance(term, str) and 1 <= len(term.strip()) <= 500 and "\0" not in term,
        "INVALID_ARGUMENT",
        "query 需要 1 至 500 个有效字符",
    )
    project_id, layer, kind, offset, limit = _validate_filter_args(args, allowed_projects)
    tokens = [tok for tok in _SPLIT_RE.split(term.strip().lower()) if tok]
    matched: list[tuple[float, tuple, dict, dict]] = []
    for entry in entries:
        if project_id is not None and entry.get("projectId") != project_id:
            continue
        if layer is not None and entry.get("layer") != layer:
            continue
        if kind is not None and (entry.get("kind") or entry.get("type")) != kind:
            continue
        projected = _project_entry(entry)
        score = _score_entry(projected, term, tokens)
        if score > 0:
            matched.append((score, _sort_key(entry), entry, projected))

    # Deduplicate by normalized content fingerprint while retaining the highest-priority /
    # newest approved entry and preserving the best match score plus all source citations.
    matched.sort(key=lambda row: row[1])
    grouped: dict[str, list] = {}
    deduped_count = 0
    for score, skey, entry, projected in matched:
        fp = _entry_fingerprint(projected)
        if fp not in grouped:
            grouped[fp] = [score, skey, projected, []]
        else:
            if score > grouped[fp][0]:
                grouped[fp][0] = score
            grouped[fp][3].append(entry)
            deduped_count += 1

    scored: list[tuple[float, tuple, dict]] = []
    for best_score, skey, projected, duplicates in grouped.values():
        projected["match_score"] = best_score
        _merge_deduped_projection(projected, duplicates)
        scored.append((best_score, skey, projected))
    scored.sort(key=lambda row: (-row[0], row[1]))
    page_items, truncated = _bound_memory_page([row[2] for row in scored[offset : offset + limit]])
    result = {
        "total": len(scored),
        "offset": offset,
        "limit": limit,
        "deduped_count": deduped_count,
        "query": clean(term.strip())[0],
        "allowed_projects": allowed_projects,
        "authority": "approved_active_only",
        "items": page_items,
    }
    if truncated:
        result["truncated"] = True
    return result


def get_memory(memory_config: dict | None, access, args: dict) -> dict:
    entries, _ = _authoritative_entries(memory_config, access)
    memory_id = args.get("memory_id")
    require(
        isinstance(memory_id, str) and 1 <= len(memory_id.strip()) <= 128 and "\0" not in memory_id,
        "INVALID_ARGUMENT",
        "memory_id 无效",
    )
    content_offset, content_limit = query._parse_content_slice_args(args)
    wanted = memory_id.strip()
    for entry in entries:
        if entry.get("id") == wanted:
            projected = _project_entry(entry, include_evidence_hint=True)
            raw_content = projected.get("content")
            if isinstance(raw_content, str):
                sliced = query.slice_bounded_text(
                    raw_content, offset=content_offset, max_chars=content_limit
                )
                projected["content"] = sliced["content"]
                projected["truncated"] = sliced["truncated"]
                projected["content_sha256"] = sliced["content_sha256"]
                if sliced["is_partial"]:
                    projected["content_offset"] = sliced["content_offset"]
                    projected["content_returned_chars"] = sliced["content_returned_chars"]
                    projected["content_total_chars"] = sliced["content_total_chars"]
                    projected["next_content_offset"] = sliced["next_content_offset"]
                    projected["continuation"] = (
                        {"content_offset": sliced["next_content_offset"], "content_limit": content_limit}
                        if sliced["truncated"]
                        else None
                    )
            else:
                if content_offset > 0:
                    raise ServiceError("INVALID_ARGUMENT", "空正文不支持非零 content_offset")
                projected["truncated"] = False
                projected["content_sha256"] = None
            return projected
    raise ServiceError("ACCESS_DENIED", "记忆不存在或当前未授权")


def _resolve_queue_dir(vault_root: Path, memory_config: dict) -> Path:
    configured = memory_config.get("proposal_queue_dir")
    queue_dir = Path(configured) if configured else (vault_root / "memory-proposals")
    require(queue_dir.is_absolute(), "UNSAFE_PATH", "候选队列目录必须是绝对路径")
    if queue_dir.exists():
        require(
            queue_dir.resolve() == queue_dir and queue_dir.is_dir() and not queue_dir.is_symlink(),
            "UNSAFE_PATH",
            "候选队列目录不能是符号链接或普通文件",
        )
    else:
        parent = queue_dir.parent
        require(parent.exists() and parent.resolve() == parent, "UNSAFE_PATH", "候选队列父目录不可用或含符号链接")
        queue_dir.mkdir(exist_ok=True)
    return queue_dir


def propose_memory(vault_root: Path, memory_config: dict | None, access, args: dict) -> dict:
    raw_entries, allowed_set = _load_raw_memory_entries(memory_config)
    project_id = args.get("project_id")
    require(
        isinstance(project_id, str) and project_id in allowed_set,
        "ACCESS_DENIED",
        "目标项目不在记忆授权范围内",
    )
    layer = args.get("layer")
    kind = args.get("kind")
    require(
        isinstance(layer, str) and isinstance(kind, str) and layer_allows_kind(layer, kind),
        "INVALID_ARGUMENT",
        f"层级 {layer} 与类型 {kind} 组合不符合翰林记忆模型约束",
    )
    raw_title = args.get("title")
    raw_content = args.get("content")
    require(
        isinstance(raw_title, str) and 1 <= len(raw_title.strip()) <= MAX_TITLE_CHARS and "\0" not in raw_title,
        "INVALID_ARGUMENT",
        f"title 需为 1 至 {MAX_TITLE_CHARS} 字符的非空字符串",
    )
    require(
        isinstance(raw_content, str) and 1 <= len(raw_content.strip()) <= MAX_CONTENT_CHARS and "\0" not in raw_content,
        "INVALID_ARGUMENT",
        f"content 需为 1 至 {MAX_CONTENT_CHARS} 字符的非空字符串",
    )
    raw_rationale = args.get("rationale")
    if raw_rationale is not None:
        require(
            isinstance(raw_rationale, str) and len(raw_rationale.strip()) <= MAX_RATIONALE_CHARS and "\0" not in raw_rationale,
            "INVALID_ARGUMENT",
            f"rationale 不能超过 {MAX_RATIONALE_CHARS} 字符",
        )
    agent_name = args.get("agent_name", "external-agent")
    require(
        isinstance(agent_name, str) and 1 <= len(agent_name.strip()) <= MAX_AGENT_NAME_CHARS and "\0" not in agent_name,
        "INVALID_ARGUMENT",
        "agent_name 无效",
    )
    agent_name = agent_name.strip()

    source_provider = args.get("source_provider")
    source_id = args.get("source_id")
    conversation_id = args.get("conversation_id")
    node_key = args.get("node_key")
    if source_provider is not None:
        require(source_provider in registered_providers(), "INVALID_ARGUMENT", "未知 source_provider")
        require(source_provider != "dot", "ACCESS_DENIED", "Dot 来源禁止用于记忆提炼或提案")
    if source_provider is not None or source_id is not None or conversation_id is not None:
        require(
            isinstance(source_provider, str) and isinstance(conversation_id, str) and bool(conversation_id.strip()),
            "INVALID_ARGUMENT",
            "提供对话来源时必须同时指定 source_provider 与 conversation_id",
        )
        matched_rules = access.select(provider=source_provider, source_id=source_id, cid=conversation_id)
        require(bool(matched_rules), "ACCESS_DENIED", "所引用的来源对话不在当前授权范围或已撤权")
        resolved_source_id = source_id or matched_rules[0]["source_id"]
    else:
        resolved_source_id = None

    redactions: dict[str, int] = {}
    cleaned_title = str(_safe_clean(raw_title.strip(), redactions))
    cleaned_content = str(_safe_clean(raw_content.strip(), redactions))
    cleaned_rationale = str(_safe_clean(raw_rationale.strip(), redactions)) if isinstance(raw_rationale, str) and raw_rationale.strip() else None

    normalized_content = _normalize_text(cleaned_content)
    raw_seed_refs = args.get("hanlinSeedRefs")
    seed_refs: list[str] = []
    if raw_seed_refs is not None:
        require(
            isinstance(raw_seed_refs, list)
            and len(raw_seed_refs) <= 64
            and all(isinstance(r, str) and 1 <= len(r.strip()) <= 128 and "\0" not in r for r in raw_seed_refs),
            "INVALID_ARGUMENT",
            "hanlinSeedRefs 必须为非空字符串数组",
        )
        seed_refs = [r.strip() for r in raw_seed_refs]
    seed_ref_set = set(seed_refs)

    for existing in raw_entries:
        if not isinstance(existing, dict):
            continue
        if existing.get("projectId") != project_id:
            continue
        if existing.get("status") not in ("active", "candidate"):
            continue
        existing_norm = _normalize_text(str(existing.get("content") or ""))
        if existing_norm == normalized_content:
            return {
                "ok": True,
                "proposal_id": None,
                "status": "duplicate_in_store",
                "existing_memory_id": existing.get("id"),
                "existing_status": existing.get("status"),
                "approval": existing.get("approval"),
                "duplicate": True,
                "auto_approved": False,
                "redactions": redactions,
                "notice": "记忆库中已存在同项目同内容条目，未重复提交。",
            }
        if seed_ref_set and existing.get("id") in seed_ref_set and existing_norm:
            if existing_norm in normalized_content or normalized_content in existing_norm:
                return {
                    "ok": True,
                    "proposal_id": None,
                    "status": "echo_blocked",
                    "existing_memory_id": existing.get("id"),
                    "existing_status": existing.get("status"),
                    "approval": existing.get("approval"),
                    "duplicate": True,
                    "auto_approved": False,
                    "redactions": redactions,
                    "notice": "检测到基于 hanlinSeedRefs 的同源改写回声，已拦截未入队。",
                }
            seed_chars = set(existing_norm)
            prop_chars = set(normalized_content)
            if seed_chars and (len(seed_chars & prop_chars) / len(seed_chars)) >= 0.75:
                return {
                    "ok": True,
                    "proposal_id": None,
                    "status": "echo_blocked",
                    "existing_memory_id": existing.get("id"),
                    "existing_status": existing.get("status"),
                    "approval": existing.get("approval"),
                    "duplicate": True,
                    "auto_approved": False,
                    "redactions": redactions,
                    "notice": "检测到基于 hanlinSeedRefs 的同源改写回声，已拦截未入队。",
                }

    proposal_digest = digest(encode([project_id, layer, kind, _normalize_text(cleaned_title), normalized_content]))
    queue_dir = _resolve_queue_dir(vault_root, memory_config)
    for path in sorted(queue_dir.glob(f"{PROPOSAL_ID_PREFIX}*.json")):
        if not path.is_file() or path.is_symlink():
            continue
        try:
            existing_prop = json.loads(path.read_bytes().decode("utf-8"))
        except (OSError, UnicodeDecodeError, ValueError):
            continue
        if existing_prop.get("status") == "queued" and existing_prop.get("digest") == proposal_digest:
            return {
                "ok": True,
                "proposal_id": existing_prop.get("proposal_id"),
                "status": "queued_pending",
                "approval": "Pending",
                "duplicate": True,
                "auto_approved": False,
                "redactions": redactions,
                "notice": "隔离待审队列中已有相同候选，未重复入队。",
            }

    proposal_id = f"{PROPOSAL_ID_PREFIX}{uuid4().hex}"
    note_parts = [f"external_agent={agent_name}", f"proposal_id={proposal_id}"]
    if node_key:
        note_parts.append(f"node_key={str(node_key).strip()[:64]}")
    if cleaned_rationale:
        note_parts.append(f"rationale={cleaned_rationale[:100]}")
    note = "; ".join(note_parts)[:200]
    if source_provider and conversation_id:
        source_obj = {
            "kind": "session_ref",
            "sessionId": conversation_id.strip()[:120],
            "projectId": project_id,
            "ref": f"hanlin-service/{source_provider}/{resolved_source_id}"[:160],
            "note": note,
        }
    else:
        source_obj = {
            "kind": "manual",
            "projectId": project_id,
            "ref": f"external-agent/{agent_name}"[:160],
            "note": note,
        }

    record = {
        "schema_version": 1,
        "proposal_id": proposal_id,
        "digest": proposal_digest,
        "status": "queued",
        "created_at": now(),
        "agent_name": agent_name,
        "project_id": project_id,
        "layer": layer,
        "kind": kind,
        "title": cleaned_title,
        "content": cleaned_content,
        "rationale": cleaned_rationale,
        **({"hanlinSeedRefs": seed_refs} if seed_refs else {}),
        "source": source_obj,
        "redactions": redactions,
        "ingested_at": None,
        "memory_id": None,
    }
    target = queue_dir / f"{proposal_id}.json"
    atomic_json(target, record)
    return {
        "ok": True,
        "proposal_id": proposal_id,
        "status": "queued_pending",
        "approval": "Pending",
        "duplicate": False,
        "auto_approved": False,
        "project_id": project_id,
        "layer": layer,
        "kind": kind,
        "redactions": redactions,
        "notice": "已写入隔离待审队列，尚未生效；需在 DSH 翰林院面板人工审核批准后才进入共享记忆库。",
    }


def memory_health(memory_config: dict | None) -> dict:
    if memory_config is None:
        return {"configured": False}
    path = Path(memory_config["path"])
    status = "ok"
    total_entries = None
    approved_entries = None
    try:
        raw_entries, allowed_set = _load_raw_memory_entries(memory_config)
        total_entries = len(raw_entries)
        approved_entries = sum(
            1
            for e in raw_entries
            if isinstance(e, dict)
            and e.get("status") == "active"
            and e.get("lifecycle", "Active") == "Active"
            and e.get("approval") == "Approved"
            and e.get("approvedBy") == "user"
            and e.get("projectId") in allowed_set
        )
    except ServiceError:
        status = "unavailable"
    return {
        "configured": True,
        "status": status,
        "allowed_projects": list(memory_config["allowed_projects"]),
        "total_entries": total_entries,
        "authorized_approved_entries": approved_entries,
        "path_exists": path.is_file(),
    }
