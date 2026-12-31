"""Pure-Python standalone reviewer for the isolated Hanlin Pending proposal queue.

This module is strictly for local human CLI operations (never exposed via MCP).
It lets standalone Hanlin users inspect, verify evidence for, approve, reject, or
interactively triage Pending proposals created by `onboarding` or MCP `propose_memory`,
writing approved entries atomically into `memory.json` while preserving revocation
monotonicity and append-only audit logs.
"""

from __future__ import annotations

import json
from pathlib import Path
import re
import sys
import time
from typing import TextIO
from uuid import uuid4

from .access import load_memory_store_config
from .adapters import scrub
from .memory import (
    MEMORY_VERSION,
    PROPOSAL_ID_PREFIX,
    _is_revoked,
    _load_raw_memory_entries,
    _resolve_queue_dir,
    layer_allows_kind,
)
from .service import Service, ServiceError
from .vault import atomic_json, encode, now, require


VALID_STATUSES = ("queued", "approved", "rejected", "all")
_NODE_KEY_RE = re.compile(r"(?:^|;\s*)node_key=([^;\s]+)")
_PROVIDER_REF_RE = re.compile(r"^hanlin-service/([^/]+)/([^/]+)$")


def _extract_source_ref(record: dict) -> dict | None:
    source = record.get("source")
    if not isinstance(source, dict) or source.get("kind") != "session_ref":
        return None
    ref = str(source.get("ref") or "")
    match = _PROVIDER_REF_RE.match(ref)
    if not match:
        return None
    provider, source_id = match.group(1), match.group(2)
    cid = source.get("sessionId")
    if not isinstance(cid, str) or not cid.strip():
        return None
    note = str(source.get("note") or "")
    nk_match = _NODE_KEY_RE.search(note)
    return {
        "provider": provider,
        "source_id": source_id,
        "conversation_id": cid.strip(),
        "node_key": nk_match.group(1) if nk_match else None,
    }


def _queue_and_memory_config(service: Service) -> tuple[dict, Path]:
    memory_config = load_memory_store_config(service.config, require_strict=service.require_strict)
    require(
        memory_config is not None,
        "MEMORY_NOT_CONFIGURED",
        "当前服务未配置 memory_store，无法审阅待审队列",
    )
    queue_dir = _resolve_queue_dir(service.vault.root, memory_config)
    return memory_config, queue_dir


def _audit_path(queue_dir: Path) -> Path:
    return queue_dir / "proposal-audit.jsonl"


def _append_audit(queue_dir: Path, event: dict) -> None:
    path = _audit_path(queue_dir)
    line = encode(event) + "\n"
    with path.open("a", encoding="utf-8") as stream:
        stream.write(line)
        stream.flush()


def _load_proposal_files(queue_dir: Path) -> list[tuple[Path, dict]]:
    rows: list[tuple[Path, dict]] = []
    for path in sorted(queue_dir.glob(f"{PROPOSAL_ID_PREFIX}*.json")):
        if not path.is_file() or path.is_symlink():
            continue
        try:
            record = json.loads(path.read_bytes().decode("utf-8"))
        except (OSError, UnicodeDecodeError, ValueError):
            continue
        if isinstance(record, dict) and isinstance(record.get("proposal_id"), str):
            rows.append((path, record))
    rows.sort(key=lambda item: (str(item[1].get("created_at") or ""), item[1]["proposal_id"]))
    return rows


def _find_proposal(queue_dir: Path, proposal_id: str) -> tuple[Path, dict]:
    require(
        isinstance(proposal_id, str)
        and proposal_id.startswith(PROPOSAL_ID_PREFIX)
        and "/" not in proposal_id
        and "\\" not in proposal_id
        and ".." not in proposal_id,
        "INVALID_ARGUMENT",
        "proposal_id 格式无效",
    )
    target = queue_dir / f"{proposal_id}.json"
    require(target.is_file() and not target.is_symlink(), "NOT_FOUND", f"未找到候选提案：{proposal_id}")
    try:
        record = json.loads(target.read_bytes().decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        raise ServiceError("STATE_INVALID", "候选提案文件损坏") from exc
    require(isinstance(record, dict) and record.get("proposal_id") == proposal_id, "STATE_INVALID", "候选提案内容无效")
    return target, record


def _validate_reviewer(reviewer: str, reason: str | None, *, require_reason: bool) -> tuple[str, str]:
    require(
        isinstance(reviewer, str) and bool(reviewer.strip()) and reviewer == reviewer.strip() and len(reviewer) <= 60,
        "INVALID_ARGUMENT",
        "必须提供有效审核人（1-60 字符，无首尾空白）",
    )
    clean_reason = (reason or "").strip()
    if require_reason:
        require(bool(clean_reason), "INVALID_ARGUMENT", "驳回提案必须填写原因")
    else:
        clean_reason = clean_reason or "人工审阅批准"
    require(len(clean_reason) <= 300, "INVALID_ARGUMENT", "审核说明不能超过 300 字符")
    require(
        scrub(reviewer) == reviewer and scrub(clean_reason) == clean_reason,
        "INVALID_ARGUMENT",
        "审核人或说明包含敏感字段，已拒绝写入",
    )
    return reviewer, clean_reason


def _trace_proposal_evidence(service: Service, record: dict) -> dict | None:
    ref = _extract_source_ref(record)
    if ref is None:
        return None
    if not ref.get("node_key"):
        return {"verified": False, "source_ref": ref, "note": "提案仅关联会话，未指定具体 node_key"}
    try:
        traced = service.call(
            "trace_evidence",
            {
                "provider": ref["provider"],
                "source_id": ref["source_id"],
                "conversation_id": ref["conversation_id"],
                "node_key": ref["node_key"],
            },
        )
    except ServiceError as exc:
        return {"verified": False, "source_ref": ref, "error": exc.code, "message": exc.message}
    msg = traced.get("message") or {}
    return {
        "verified": bool(traced.get("original_text_verified")),
        "source_ref": ref,
        "role": msg.get("role"),
        "excerpt": str(msg.get("content") or "")[:400],
        "content_sha256": traced.get("content_sha256"),
    }


def list_proposals(
    service: Service,
    *,
    status: str = "queued",
    project_id: str | None = None,
) -> dict:
    require(status in VALID_STATUSES, "INVALID_ARGUMENT", f"status 必须是 {VALID_STATUSES} 之一")
    memory_config, queue_dir = _queue_and_memory_config(service)
    rows = _load_proposal_files(queue_dir)
    items: list[dict] = []
    for _, rec in rows:
        rec_status = rec.get("status", "queued")
        if status != "all" and rec_status != status:
            continue
        if project_id is not None and rec.get("project_id") != project_id:
            continue
        items.append({
            "proposal_id": rec["proposal_id"],
            "status": rec_status,
            "project_id": rec.get("project_id"),
            "layer": rec.get("layer"),
            "kind": rec.get("kind"),
            "title": rec.get("title"),
            "agent_name": rec.get("agent_name"),
            "created_at": rec.get("created_at"),
            "traced": _extract_source_ref(rec) is not None,
            "memory_id": rec.get("memory_id"),
        })
    return {
        "queue_dir": str(queue_dir),
        "allowed_projects": list(memory_config["allowed_projects"]),
        "status_filter": status,
        "total": len(items),
        "items": items,
    }


def show_proposal(service: Service, proposal_id: str, *, include_evidence: bool = True) -> dict:
    _, queue_dir = _queue_and_memory_config(service)
    _, record = _find_proposal(queue_dir, proposal_id)
    result = {"proposal": record}
    if include_evidence:
        result["evidence"] = _trace_proposal_evidence(service, record)
    return result


def approve_proposal(
    service: Service,
    proposal_id: str,
    *,
    reviewer: str,
    reason: str | None = None,
    confirm: bool = False,
) -> dict:
    require(service.project is None, "ACCESS_DENIED", "审批待审提案仅可在本地管理员入口执行")
    require(confirm, "CONFIRMATION_REQUIRED", "批准提案写入记忆库必须显式传入 --confirm")
    reviewer, clean_reason = _validate_reviewer(reviewer, reason, require_reason=False)
    memory_config, queue_dir = _queue_and_memory_config(service)

    with service.vault.lock():
        target, record = _find_proposal(queue_dir, proposal_id)
        require(record.get("status") == "queued", "INVALID_STATE", f"提案当前状态为 {record.get('status')}，不可重复批准")

        project_id = record.get("project_id")
        layer = record.get("layer")
        kind = record.get("kind")
        require(
            isinstance(project_id, str) and project_id in memory_config["allowed_projects"],
            "ACCESS_DENIED",
            "提案所属项目不在当前 memory_store 授权范围内",
        )
        require(
            isinstance(layer, str) and isinstance(kind, str) and layer_allows_kind(layer, kind),
            "INVALID_ARGUMENT",
            "提案层级与类型不符合翰林记忆模型约束",
        )

        # Enforce revocation monotonicity before promoting into memory.json
        access, _ = service._access()
        source_ref = _extract_source_ref(record)
        if source_ref is not None:
            matched = access.select(
                provider=source_ref["provider"],
                source_id=source_ref["source_id"],
                cid=source_ref["conversation_id"],
            )
            require(bool(matched), "ACCESS_DENIED", "提案引用的原始对话已撤权或不在当前授权范围，拒绝批准")

        raw_entries, _ = _load_raw_memory_entries(memory_config)
        memory_path = Path(memory_config["path"]).resolve()
        try:
            payload = json.loads(memory_path.read_bytes().decode("utf-8"))
        except (OSError, UnicodeDecodeError, ValueError) as exc:
            raise ServiceError("MEMORY_UNAVAILABLE", "记忆库不可读取或 JSON 格式损坏") from exc

        epoch_ms = int(time.time() * 1000)
        memory_id = f"mem-{uuid4().hex[:16]}"
        logical_id = f"log-{uuid4().hex[:12]}"
        source_obj = dict(record.get("source") or {})
        entry = {
            "id": memory_id,
            "logicalId": logical_id,
            "projectId": project_id,
            "layer": layer,
            "kind": kind,
            "type": kind,
            "title": record.get("title", ""),
            "content": record.get("content", ""),
            "scope": "project",
            "status": "active",
            "lifecycle": "Active",
            "approval": "Approved",
            "approvedBy": "user",
            "reviewedBy": reviewer,
            "reviewReason": clean_reason,
            "verification": "traced" if source_ref is not None else "user_approved",
            "locked": False,
            "version": 1,
            "sessionId": source_ref["conversation_id"] if source_ref is not None else None,
            "source": source_obj,
            "createdAt": epoch_ms,
            "updatedAt": epoch_ms,
            "validAt": epoch_ms,
        }
        require(not _is_revoked(entry, access.denials), "ACCESS_DENIED", "条目命中撤权账本，拒绝批准")

        updated_entries = list(raw_entries)
        updated_entries.append(entry)
        updated_payload = dict(payload, version=MEMORY_VERSION, entries=updated_entries)
        atomic_json(memory_path, updated_payload)

        timestamp = now()
        updated_record = dict(
            record,
            status="approved",
            ingested_at=timestamp,
            memory_id=memory_id,
            reviewed_by=reviewer,
            review_reason=clean_reason,
            reviewed_at=timestamp,
        )
        atomic_json(target, updated_record)
        _append_audit(
            queue_dir,
            {
                "action": "approve",
                "at": timestamp,
                "proposal_id": proposal_id,
                "memory_id": memory_id,
                "project_id": project_id,
                "layer": layer,
                "kind": kind,
                "reviewer": reviewer,
                "reason": clean_reason,
            },
        )
        return {
            "ok": True,
            "action": "approve",
            "proposal_id": proposal_id,
            "memory_id": memory_id,
            "project_id": project_id,
            "layer": layer,
            "kind": kind,
            "reviewer": reviewer,
            "approved_at": timestamp,
        }


def reject_proposal(
    service: Service,
    proposal_id: str,
    *,
    reviewer: str,
    reason: str,
) -> dict:
    require(service.project is None, "ACCESS_DENIED", "审批待审提案仅可在本地管理员入口执行")
    reviewer, clean_reason = _validate_reviewer(reviewer, reason, require_reason=True)
    _, queue_dir = _queue_and_memory_config(service)

    with service.vault.lock():
        target, record = _find_proposal(queue_dir, proposal_id)
        require(record.get("status") == "queued", "INVALID_STATE", f"提案当前状态为 {record.get('status')}，不可重复驳回")
        timestamp = now()
        updated_record = dict(
            record,
            status="rejected",
            reviewed_by=reviewer,
            review_reason=clean_reason,
            reviewed_at=timestamp,
        )
        atomic_json(target, updated_record)
        _append_audit(
            queue_dir,
            {
                "action": "reject",
                "at": timestamp,
                "proposal_id": proposal_id,
                "project_id": record.get("project_id"),
                "reviewer": reviewer,
                "reason": clean_reason,
            },
        )
        return {
            "ok": True,
            "action": "reject",
            "proposal_id": proposal_id,
            "reviewer": reviewer,
            "reason": clean_reason,
            "rejected_at": timestamp,
        }


def proposal_history(service: Service, *, proposal_id: str | None = None) -> dict:
    _, queue_dir = _queue_and_memory_config(service)
    path = _audit_path(queue_dir)
    events: list[dict] = []
    if path.is_file() and not path.is_symlink():
        for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
            if not line.strip():
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if isinstance(row, dict) and (proposal_id is None or row.get("proposal_id") == proposal_id):
                events.append(row)
    return {"total": len(events), "items": events}


def triage_proposals(
    service: Service,
    *,
    reviewer: str,
    project_id: str | None = None,
    stdin: TextIO | None = None,
    stdout: TextIO | None = None,
) -> dict:
    """Interactive terminal review loop for all queued Pending proposals."""
    reviewer, _ = _validate_reviewer(reviewer, None, require_reason=False)
    in_stream = stdin if stdin is not None else sys.stdin
    out_stream = stdout if stdout is not None else sys.stdout

    listing = list_proposals(service, status="queued", project_id=project_id)
    approved: list[str] = []
    rejected: list[str] = []
    skipped: list[str] = []
    failed: list[dict] = []

    items = listing["items"]
    if not items:
        out_stream.write("当前没有待审的 Pending 提案。\n")
        out_stream.flush()
        return {"ok": True, "reviewed": 0, "approved": approved, "rejected": rejected, "skipped": skipped, "failed": failed}

    for idx, summary in enumerate(items, start=1):
        pid = summary["proposal_id"]
        detail = show_proposal(service, pid, include_evidence=True)
        prop = detail["proposal"]
        ev = detail.get("evidence")
        out_stream.write(
            f"\n[{idx}/{len(items)}] {pid} | {prop.get('project_id')} | {prop.get('layer')}/{prop.get('kind')}\n"
            f"标题: {prop.get('title')}\n"
            f"内容: {prop.get('content')}\n"
            f"理由: {prop.get('rationale') or '-'}\n"
            f"来源: {prop.get('agent_name')} ({'已溯源' if summary['traced'] else '未溯源/外部迁入'})\n"
        )
        if ev and ev.get("excerpt"):
            out_stream.write(f"原档摘录({ev.get('role')}): {ev['excerpt'][:160]}\n")
        out_stream.write("操作 [a=批准 / r=驳回 / s=跳过 / q=退出]: ")
        out_stream.flush()

        line = in_stream.readline()
        if not line:
            break
        choice = line.strip().lower()
        if choice in ("q", "quit"):
            break
        if choice in ("a", "approve", "y", "yes"):
            try:
                res = approve_proposal(service, pid, reviewer=reviewer, reason="交互式审阅批准", confirm=True)
                approved.append(res["memory_id"])
                out_stream.write(f"已批准 -> {res['memory_id']}\n")
            except ServiceError as exc:
                failed.append({"proposal_id": pid, "error": exc.code, "message": exc.message})
                out_stream.write(f"批准失败: [{exc.code}] {exc.message}\n")
        elif choice in ("r", "reject", "n", "no"):
            out_stream.write("驳回原因 [不符合记忆标准]: ")
            out_stream.flush()
            reason_line = in_stream.readline()
            reason = (reason_line.strip() if reason_line else "") or "不符合记忆标准"
            try:
                reject_proposal(service, pid, reviewer=reviewer, reason=reason)
                rejected.append(pid)
                out_stream.write(f"已驳回 -> {pid}\n")
            except ServiceError as exc:
                failed.append({"proposal_id": pid, "error": exc.code, "message": exc.message})
                out_stream.write(f"驳回失败: [{exc.code}] {exc.message}\n")
        else:
            skipped.append(pid)
            out_stream.write("已跳过\n")
        out_stream.flush()

    return {
        "ok": True,
        "reviewed": len(approved) + len(rejected) + len(skipped),
        "approved": approved,
        "rejected": rejected,
        "skipped": skipped,
        "failed": failed,
    }
