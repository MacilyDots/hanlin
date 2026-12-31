"""Tests for MCP outputSafetyMode _meta, self-bounded anti-truncation slicing, and deterministic dedup."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

from service_harness import Harness, temporary_run, write_json


EXPECTED_SAFETY_MODES = {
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


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _write_dsh_session(path: Path, cid: str, messages: list[tuple[str, str]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    rows = [{"version": 4, "id": cid}]
    for seq, (role, text) in enumerate(messages, 1):
        if role == "user":
            rows.append(
                {
                    "type": "user/message",
                    "seq": seq,
                    "time": 1766570000000 + seq * 1000,
                    "data": {
                        "role": "user",
                        "source": {"kind": "user"},
                        "content": [{"type": "text", "text": text}],
                    },
                }
            )
        else:
            rows.append(
                {
                    "type": "assistant/message",
                    "seq": seq,
                    "time": 1766570000000 + seq * 1000,
                    "data": {
                        "message": {
                            "id": f"asst-{seq}",
                            "role": "assistant",
                            "source": {"kind": "model"},
                            "content": [{"type": "text", "text": text}],
                        }
                    },
                }
            )
    path.write_text(
        "".join(json.dumps(item, ensure_ascii=False) + "\n" for item in rows),
        encoding="utf-8",
    )


class McpSafetyAndDedupTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = temporary_run()
        self.h = Harness(temp.name)
        self.addCleanup(temp.cleanup)

    def _setup_dsh_and_memory(
        self,
        *,
        messages: list[tuple[str, str]],
        memory_entries: list[dict],
        allowed_projects: list[str] | None = None,
    ) -> tuple[str, Path]:
        cid = "conv-safety-001"
        session_file = self.h.root / "dsh-sessions" / cid / "session.v4.jsonl"
        _write_dsh_session(session_file, cid, messages)
        memory_file = self.h.root / "memory.json"
        write_json(memory_file, {"version": 1, "epoch": 1, "entries": memory_entries, "audit": []})
        cfg = {
            "strict_scope": True,
            "metrics": False,
            "sources": [
                {
                    "provider": "dsh",
                    "source_id": "dsh-safety",
                    "project_id": "project-dsh",
                    "conversation_id": cid,
                    "permission_scope": "local_audit",
                    "path": str(session_file),
                }
            ],
            "memory_store": {
                "path": str(memory_file),
                "allowed_projects": allowed_projects or ["project-dsh", "hanlin-service"],
            },
        }
        write_json(self.h.config, cfg)
        self.h.cli("init")
        self.assertEqual(self.h.cli("scan")["failed"], 0)
        return cid, memory_file

    def _init_protocol(self, mcp, version: str = "2025-11-25") -> dict:
        result = mcp.request(
            "initialize",
            protocolVersion=version,
            capabilities={},
            clientInfo={"name": "hanlin-safety-tests", "version": "1"},
        )["result"]
        mcp._send({"method": "notifications/initialized"})
        return result

    def test_all_14_tools_declare_output_safety_mode_meta_across_protocols(self) -> None:
        self._setup_dsh_and_memory(messages=[("user", "短消息测试")], memory_entries=[])

        for version in ("2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"):
            with self.subTest(protocol_version=version):
                with self.h.mcp() as mcp:
                    init = self._init_protocol(mcp, version)
                    self.assertEqual(init["protocolVersion"], version)
                    tools = {t["name"]: t for t in mcp.request("tools/list")["result"]["tools"]}
                    self.assertEqual(len(tools), 14)
                    self.assertEqual(set(tools), set(EXPECTED_SAFETY_MODES))
                    for name, expected_mode in EXPECTED_SAFETY_MODES.items():
                        meta = tools[name].get("_meta")
                        self.assertIsInstance(meta, dict, f"{name} missing _meta")
                        self.assertEqual(meta.get("alma/outputSafetyMode"), expected_mode, name)

        with self.h.mcp("--read-only", project="project-dsh") as mcp:
            self._init_protocol(mcp, "2025-11-25")
            tools = {t["name"]: t for t in mcp.request("tools/list")["result"]["tools"]}
            self.assertEqual(len(tools), 12)
            for name, tool in tools.items():
                self.assertEqual(tool["_meta"]["alma/outputSafetyMode"], EXPECTED_SAFETY_MODES[name])

        with self.h.mcp("--read-only", "--allow-propose", project="project-dsh") as mcp:
            self._init_protocol(mcp, "2025-11-25")
            tools = {t["name"]: t for t in mcp.request("tools/list")["result"]["tools"]}
            self.assertEqual(len(tools), 13)
            self.assertEqual(tools["propose_memory"]["_meta"]["alma/outputSafetyMode"], "exact")

    def test_trace_evidence_and_get_messages_self_bounded_truncation_and_reassembly(self) -> None:
        short_head = "首条短消息：用于验证消息边界分页。"
        # > 25,000 chars and > 60,000 UTF-8 bytes (mixed CJK + ASCII) to trigger both char & byte guards
        long_body = "".join(f"[段落{i:04d}]翰林自保防截断测试原文ABC123-" for i in range(1050))
        self.assertGreater(len(long_body), 25000)
        self.assertGreater(len(long_body.encode("utf-8")), 50000)
        long_sha = _sha256_text(long_body)
        short_tail = "尾条短消息：续读完超长消息后仍可完整取回。"

        cid, _ = self._setup_dsh_and_memory(
            messages=[
                ("user", short_head),
                ("assistant", long_body),
                ("user", short_tail),
            ],
            memory_entries=[],
        )
        selector = {"provider": "dsh", "source_id": "dsh-safety", "conversation_id": cid}

        with self.h.mcp("--read-only", project="project-dsh") as mcp:
            self._init_protocol(mcp, "2025-11-25")

            # 1) get_messages default call stops cleanly at message boundary before oversized message
            ok, page1 = mcp.call("get_messages", **selector, start=1, end=10)
            self.assertTrue(ok, page1)
            self.assertTrue(page1["truncated"])
            self.assertEqual(page1["total"], 3)
            self.assertEqual(page1["returned"], 1)
            self.assertEqual(len(page1["items"]), 1)
            self.assertEqual(page1["items"][0]["content"], short_head)
            self.assertEqual(page1["next_offset"], 1)
            self.assertEqual(page1["continuation"]["mode"], "message_page")
            self.assertEqual(page1["continuation"]["offset"], 1)

            # 2) Follow next_offset=1 -> gets first bounded verbatim chunk of long_body
            ok, chunk0 = mcp.call("get_messages", **selector, start=1, end=10, offset=page1["next_offset"])
            self.assertTrue(ok, chunk0)
            self.assertTrue(chunk0["truncated"])
            self.assertEqual(chunk0["returned"], 1)
            self.assertEqual(chunk0["content_sha256"], long_sha)
            self.assertEqual(chunk0["content_total_chars"], len(long_body))
            self.assertEqual(chunk0["content_offset"], 0)
            self.assertIsInstance(chunk0["next_content_offset"], int)
            self.assertGreater(chunk0["next_content_offset"], 0)
            self.assertEqual(chunk0["next_offset"], 2)
            self.assertEqual(chunk0["continuation"]["mode"], "content_chunk")
            self.assertEqual(chunk0["continuation"]["next_message_offset"], 2)
            long_node_key = chunk0["items"][0]["node_key"]
            self.assertTrue(chunk0["items"][0]["truncated"])
            self.assertEqual(chunk0["items"][0]["content_sha256"], long_sha)
            # Single-chunk response stays strictly within safe byte budget
            self.assertLessEqual(len(chunk0["items"][0]["content"].encode("utf-8")), 24000)

            # Reassemble entire long_body via get_messages continuation cursor
            pieces = [chunk0["items"][0]["content"]]
            cursor = chunk0["continuation"]
            guard = 0
            while cursor is not None and cursor.get("mode") == "content_chunk":
                guard += 1
                self.assertLess(guard, 20, "continuation loop did not terminate")
                ok, nxt = mcp.call(
                    "get_messages",
                    **selector,
                    start=1,
                    end=10,
                    offset=cursor["offset"],
                    limit=cursor["limit"],
                    content_offset=cursor["content_offset"],
                    content_limit=cursor["content_limit"],
                )
                self.assertTrue(ok, nxt)
                self.assertEqual(nxt["content_sha256"], long_sha)
                self.assertEqual(nxt["content_offset"], cursor["content_offset"])
                pieces.append(nxt["items"][0]["content"])
                cursor = nxt.get("continuation")
                if not nxt["truncated"]:
                    self.assertIsNone(nxt["next_content_offset"])
                    break
            assembled_msgs = "".join(pieces)
            self.assertEqual(assembled_msgs, long_body)
            self.assertEqual(_sha256_text(assembled_msgs), long_sha)

            # 3) Continue to trailing message via next_message_offset=2
            ok, page_tail = mcp.call("get_messages", **selector, start=1, end=10, offset=2)
            self.assertTrue(ok, page_tail)
            self.assertFalse(page_tail["truncated"])
            self.assertEqual(len(page_tail["items"]), 1)
            self.assertEqual(page_tail["items"][0]["content"], short_tail)

            # 4) trace_evidence default call on long_body returns verified verbatim chunk + full content_sha256
            ok, tr0 = mcp.call("trace_evidence", **selector, node_key=long_node_key)
            self.assertTrue(ok, tr0)
            self.assertTrue(tr0["original_text_verified"])
            self.assertTrue(tr0["whole_source_digest_matches"])
            self.assertTrue(tr0["truncated"])
            self.assertEqual(tr0["content_sha256"], long_sha)
            self.assertEqual(tr0["content_total_chars"], len(long_body))
            self.assertEqual(tr0["message"]["content_sha256"], long_sha)
            self.assertLessEqual(len(tr0["message"]["content"].encode("utf-8")), 24000)

            # Reassemble entire long_body via trace_evidence continuation cursor
            tr_pieces = [tr0["message"]["content"]]
            tr_cont = tr0["continuation"]
            while tr_cont is not None:
                ok, tr_next = mcp.call(
                    "trace_evidence",
                    **selector,
                    node_key=long_node_key,
                    content_offset=tr_cont["content_offset"],
                    content_limit=tr_cont["content_limit"],
                )
                self.assertTrue(ok, tr_next)
                self.assertTrue(tr_next["original_text_verified"])
                self.assertEqual(tr_next["content_sha256"], long_sha)
                tr_pieces.append(tr_next["message"]["content"])
                tr_cont = tr_next.get("continuation")
                if not tr_next["truncated"]:
                    self.assertIsNone(tr_next["next_content_offset"])
                    break
            assembled_trace = "".join(tr_pieces)
            self.assertEqual(assembled_trace, long_body)
            self.assertEqual(_sha256_text(assembled_trace), long_sha)

            # Out-of-bounds content_offset fails closed
            ok, oob = mcp.call(
                "trace_evidence",
                **selector,
                node_key=long_node_key,
                content_offset=len(long_body) + 1,
            )
            self.assertFalse(ok)
            self.assertEqual(oob["error"]["code"], "INVALID_ARGUMENT")

            # Short message remains untouched and keeps get_messages item == trace_evidence message
            ok, short_tr = mcp.call("trace_evidence", **selector, node_key=page1["items"][0]["node_key"])
            self.assertTrue(ok, short_tr)
            self.assertFalse(short_tr["truncated"])
            self.assertEqual(short_tr["content_sha256"], _sha256_text(short_head))
            self.assertEqual(short_tr["message"], page1["items"][0])

            # CLI trace-evidence chunk matches MCP chunk verbatim
            cli_tr0 = self.h.cli(
                "trace-evidence",
                "--provider", "dsh",
                "--source-id", "dsh-safety",
                "--conversation-id", cid,
                "--node-key", long_node_key,
                "--content-offset", "0",
                "--content-limit", "4000",
                project="project-dsh",
            )
            ok, mcp_tr0 = mcp.call(
                "trace_evidence",
                **selector,
                node_key=long_node_key,
                content_offset=0,
                content_limit=4000,
            )
            self.assertTrue(ok, mcp_tr0)
            self.assertEqual(cli_tr0, mcp_tr0)

    def test_get_memory_oversized_slicing_and_reassembly(self) -> None:
        long_mem = "".join(f"规则条款{i:04d}：禁止绕过只读边界。" for i in range(1200))
        mem_sha = _sha256_text(long_mem)
        entries = [
            {
                "id": "mem-long-001",
                "logicalId": "mem-long-001",
                "projectId": "project-dsh",
                "layer": "M4",
                "kind": "Rule",
                "type": "Rule",
                "title": "超长规则正文",
                "content": long_mem,
                "status": "active",
                "lifecycle": "Active",
                "approval": "Approved",
                "approvedBy": "user",
                "verification": "Verified",
                "locked": True,
                "version": 1,
                "createdAt": 1766570000000,
                "updatedAt": 1766570000000,
            }
        ]
        self._setup_dsh_and_memory(messages=[("user", "ok")], memory_entries=entries)

        with self.h.mcp("--read-only", project="project-dsh") as mcp:
            self._init_protocol(mcp, "2025-11-25")
            ok, first = mcp.call("get_memory", memory_id="mem-long-001")
            self.assertTrue(ok, first)
            self.assertTrue(first["truncated"])
            self.assertEqual(first["content_sha256"], mem_sha)
            parts = [first["content"]]
            cont = first["continuation"]
            while cont is not None:
                ok, nxt = mcp.call(
                    "get_memory",
                    memory_id="mem-long-001",
                    content_offset=cont["content_offset"],
                    content_limit=cont["content_limit"],
                )
                self.assertTrue(ok, nxt)
                self.assertEqual(nxt["content_sha256"], mem_sha)
                parts.append(nxt["content"])
                cont = nxt.get("continuation")
            assembled = "".join(parts)
            self.assertEqual(assembled, long_mem)
            self.assertEqual(_sha256_text(assembled), mem_sha)

    def test_memory_deterministic_dedup_preserves_priority_and_all_source_citations(self) -> None:
        cid = "conv-safety-001"
        entries = [
            # Duplicate group 1: M4 Rule (older) vs M2 Fact (newer) with punctuation/whitespace variance
            {
                "id": "mem-m4-winner",
                "logicalId": "mem-m4-winner",
                "projectId": "project-dsh",
                "layer": "M4",
                "kind": "Rule",
                "type": "Rule",
                "title": "高优先级只读边界规则",
                "content": "所有生产发布目录变更，必须经由版本化升级脚本与备份回执。",
                "sessionId": "sess-m4",
                "source": {"kind": "session_ref", "sessionId": "sess-m4", "ref": "hanlin-service/dsh/dsh-safety"},
                "status": "active",
                "lifecycle": "Active",
                "approval": "Approved",
                "approvedBy": "user",
                "locked": True,
                "version": 1,
                "createdAt": 1766570001000,
                "updatedAt": 1766570001000,
            },
            {
                "id": "mem-m2-dup",
                "logicalId": "mem-m2-dup",
                "projectId": "project-dsh",
                "layer": "M2",
                "kind": "Fact",
                "type": "Fact",
                "title": "重复表达的较低层记忆",
                "content": "所有  生产发布目录变更 必须经由版本化升级脚本与备份回执！",
                "sessionId": "sess-m2",
                "source": {"kind": "session_ref", "sessionId": "sess-m2", "ref": "hanlin-service/codex/codex-auto"},
                "status": "active",
                "lifecycle": "Active",
                "approval": "Approved",
                "approvedBy": "user",
                "locked": False,
                "version": 1,
                "createdAt": 1766570099000,
                "updatedAt": 1766570099000,
            },
            # Duplicate group 2: Same layer M3, newer wins over older, ASCII punctuation/case variance
            {
                "id": "mem-m3-old",
                "logicalId": "mem-m3-old",
                "projectId": "project-dsh",
                "layer": "M3",
                "kind": "Decision",
                "type": "Decision",
                "title": "旧版 MCP 约束",
                "content": "Use read-only MCP for hanlin-service.",
                "sessionId": "sess-old",
                "source": {"kind": "session_ref", "sessionId": "sess-old", "ref": "hanlin-service/dsh/dsh-safety"},
                "status": "active",
                "lifecycle": "Active",
                "approval": "Approved",
                "approvedBy": "user",
                "locked": False,
                "version": 1,
                "createdAt": 1766570010000,
                "updatedAt": 1766570010000,
            },
            {
                "id": "mem-m3-new",
                "logicalId": "mem-m3-new",
                "projectId": "project-dsh",
                "layer": "M3",
                "kind": "Decision",
                "type": "Decision",
                "title": "新版 MCP 约束",
                "content": "use   read only, MCP for hanlin_service!",
                "sessionId": "sess-new",
                "source": {"kind": "session_ref", "sessionId": "sess-new", "ref": "hanlin-service/antigravity/ag-auto"},
                "status": "active",
                "lifecycle": "Active",
                "approval": "Approved",
                "approvedBy": "user",
                "locked": False,
                "version": 2,
                "createdAt": 1766570020000,
                "updatedAt": 1766570020000,
            },
            # Numeric boundary: v0.1.0 vs v0.10 must NOT collide
            {
                "id": "mem-ver-a",
                "logicalId": "mem-ver-a",
                "projectId": "hanlin-service",
                "layer": "M2",
                "kind": "Fact",
                "type": "Fact",
                "title": "版本 A",
                "content": "release v0.1.0",
                "status": "active",
                "lifecycle": "Active",
                "approval": "Approved",
                "approvedBy": "user",
                "locked": False,
                "version": 1,
                "createdAt": 1766570030000,
                "updatedAt": 1766570030000,
            },
            {
                "id": "mem-ver-b",
                "logicalId": "mem-ver-b",
                "projectId": "hanlin-service",
                "layer": "M2",
                "kind": "Fact",
                "type": "Fact",
                "title": "版本 B",
                "content": "release v0.10",
                "status": "active",
                "lifecycle": "Active",
                "approval": "Approved",
                "approvedBy": "user",
                "locked": False,
                "version": 1,
                "createdAt": 1766570031000,
                "updatedAt": 1766570031000,
            },
            # Revoked source duplicate must be excluded BEFORE dedup
            {
                "id": "mem-revoked-dup",
                "logicalId": "mem-revoked-dup",
                "projectId": "project-dsh",
                "layer": "M2",
                "kind": "Fact",
                "type": "Fact",
                "title": "将被撤权的重复记忆",
                "content": "所有生产发布目录变更必须经由版本化升级脚本与备份回执",
                "sessionId": cid,
                "source": {"kind": "session_ref", "sessionId": cid, "ref": "hanlin-service/dsh/dsh-safety"},
                "status": "active",
                "lifecycle": "Active",
                "approval": "Approved",
                "approvedBy": "user",
                "locked": False,
                "version": 1,
                "createdAt": 1766570100000,
                "updatedAt": 1766570100000,
            },
        ]
        self._setup_dsh_and_memory(messages=[("user", "ok")], memory_entries=entries)

        # Revoke dsh-safety/cid first so mem-revoked-dup is never visible or cited
        self.h.cli("revoke", "--provider", "dsh", "--source-id", "dsh-safety", "--conversation-id", cid)

        with self.h.mcp("--read-only", project="project-dsh") as mcp:
            self._init_protocol(mcp, "2025-11-25")

            ok, listed = mcp.call("list_memories")
            self.assertTrue(ok, listed)
            self.assertEqual(listed["deduped_count"], 2)
            self.assertEqual(listed["total"], 4)
            ids = [item["id"] for item in listed["items"]]
            self.assertEqual(ids, ["mem-m4-winner", "mem-m3-new", "mem-ver-b", "mem-ver-a"])

            by_id = {item["id"]: item for item in listed["items"]}
            # M4 winner retained over newer M2, and M2 source citation preserved
            self.assertEqual(by_id["mem-m4-winner"]["deduped_ids"], ["mem-m2-dup"])
            self.assertEqual(len(by_id["mem-m4-winner"]["merged_sources"]), 1)
            self.assertEqual(by_id["mem-m4-winner"]["merged_sources"][0]["memory_id"], "mem-m2-dup")
            self.assertEqual(
                by_id["mem-m4-winner"]["merged_sources"][0]["evidence_hint"],
                {"provider": "codex", "source_id": "codex-auto", "conversation_id": "sess-m2"},
            )
            # Revoked entry must NOT appear in merged_sources or deduped_ids
            self.assertNotIn("mem-revoked-dup", json.dumps(listed, ensure_ascii=False))

            # M3 newer winner retained over older M3, old source citation preserved
            self.assertEqual(by_id["mem-m3-new"]["deduped_ids"], ["mem-m3-old"])
            self.assertEqual(
                by_id["mem-m3-new"]["merged_sources"][0]["evidence_hint"],
                {"provider": "dsh", "source_id": "dsh-safety", "conversation_id": "sess-old"},
            )

            # search_memories also deduplicates and preserves higher priority + citations
            ok, searched = mcp.call("search_memories", query="版本化升级脚本")
            self.assertTrue(ok, searched)
            self.assertEqual(searched["total"], 1)
            self.assertEqual(searched["deduped_count"], 1)
            self.assertEqual(searched["items"][0]["id"], "mem-m4-winner")
            self.assertEqual(searched["items"][0]["deduped_ids"], ["mem-m2-dup"])
            self.assertEqual(searched["items"][0]["merged_sources"][0]["memory_id"], "mem-m2-dup")

    def test_project_handoff_deterministic_dedup_and_citation_preservation(self) -> None:
        entries = [
            # Project-dsh M3 duplicates (same content with punctuation/whitespace diff; newer wins)
            {
                "id": "mem-h-m3-old",
                "logicalId": "mem-h-m3-old",
                "projectId": "project-dsh",
                "layer": "M3",
                "kind": "Decision",
                "title": "统一防截断契约",
                "content": "翰林 MCP 输出必须由服务端自保分片，并附带完整 SHA-256。",
                "sessionId": "sess-h-old",
                "source": {"kind": "session_ref", "sessionId": "sess-h-old", "ref": "hanlin-service/dsh/dsh-safety"},
                "status": "active",
                "lifecycle": "Active",
                "approval": "Approved",
                "approvedBy": "user",
                "verification": "Verified",
                "version": 1,
                "createdAt": 1766570001000,
                "updatedAt": 1766570001000,
            },
            {
                "id": "mem-h-m3-new",
                "logicalId": "mem-h-m3-new",
                "projectId": "project-dsh",
                "layer": "M3",
                "kind": "Decision",
                "title": "统一防截断契约",
                "content": "翰林 MCP 输出必须由服务端自保分片 并附带完整 SHA-256！",
                "sessionId": "sess-h-new",
                "source": {"kind": "session_ref", "sessionId": "sess-h-new", "ref": "hanlin-service/antigravity/ag-auto"},
                "status": "active",
                "lifecycle": "Active",
                "approval": "Approved",
                "approvedBy": "user",
                "verification": "Verified",
                "version": 2,
                "createdAt": 1766570005000,
                "updatedAt": 1766570005000,
            },
            # Cross-project duplicate in hanlin-service with same decision content
            {
                "id": "mem-h-cross-m3",
                "logicalId": "mem-h-cross-m3",
                "projectId": "hanlin-service",
                "layer": "M3",
                "kind": "Decision",
                "title": "跨项目同决议",
                "content": "翰林 MCP 输出必须由服务端自保分片，并附带完整 SHA-256",
                "sessionId": "sess-h-cross",
                "source": {"kind": "session_ref", "sessionId": "sess-h-cross", "ref": "hanlin-service/codex/codex-auto"},
                "status": "active",
                "lifecycle": "Active",
                "approval": "Approved",
                "approvedBy": "user",
                "verification": "Verified",
                "version": 1,
                "createdAt": 1766570002000,
                "updatedAt": 1766570002000,
            },
        ]
        self._setup_dsh_and_memory(messages=[("user", "短会话")], memory_entries=entries)

        with self.h.mcp("--read-only", project="project-dsh") as mcp:
            self._init_protocol(mcp, "2025-11-25")
            ok, handoff = mcp.call("get_project_handoff", include_markdown=True)
            self.assertTrue(ok, handoff)
            # 1 in-project duplicate (mem-h-m3-old) + 1 cross-project duplicate in markdown (mem-h-cross-m3)
            self.assertEqual(handoff["deduped_count"], 2)
            self.assertEqual(handoff["dedup_breakdown"]["memories"], 1)
            self.assertEqual(handoff["dedup_breakdown"]["cross_project_items"], 1)

            by_proj = {p["project_id"]: p for p in handoff["projects"]}
            dsh_proj = by_proj["project-dsh"]
            self.assertEqual(dsh_proj["deduped_count"], 1)
            self.assertEqual(dsh_proj["active_memory_count"], 1)
            # Punctuation-only duplicate must not trigger a false conflict
            self.assertEqual(dsh_proj["conflicts"], 0)
            self.assertEqual(len(dsh_proj["decisions"]), 1)
            decision = dsh_proj["decisions"][0]
            self.assertEqual(decision["id"], "mem-h-m3-new")
            self.assertEqual(decision["deduped_ids"], ["mem-h-m3-old"])
            self.assertEqual(len(decision["merged_anchors"]), 1)
            self.assertTrue(decision["merged_anchors"][0].startswith("[mem-h-m3-old@"))
            self.assertEqual(decision["merged_sources"][0]["memory_id"], "mem-h-m3-old")
            self.assertEqual(
                decision["merged_sources"][0]["evidence_hint"],
                {"provider": "dsh", "source_id": "dsh-safety", "conversation_id": "sess-h-old"},
            )
            # Markdown keeps all anchors and doesn't duplicate the decision summary line
            md = handoff["handoff_markdown"]
            self.assertIn("[mem-h-m3-new@", md)
            self.assertIn("[mem-h-m3-old@", md)
            self.assertIn("[mem-h-cross-m3@", md)
            self.assertEqual(md.count("翰林 MCP 输出必须由服务端自保分片"), 1)

    def test_get_messages_page_budget_pagination_recovers_all_messages_in_order(self) -> None:
        bodies = [f"第{i}条消息：" + ("A" * 200) for i in range(6)]
        cid, _ = self._setup_dsh_and_memory(
            messages=[("user" if i % 2 == 0 else "assistant", b) for i, b in enumerate(bodies)],
            memory_entries=[],
        )
        selector = {"provider": "dsh", "source_id": "dsh-safety", "conversation_id": cid}

        with self.h.mcp("--read-only", project="project-dsh") as mcp:
            self._init_protocol(mcp, "2025-11-25")
            collected: list[str] = []
            offset = 0
            pages = 0
            while True:
                pages += 1
                self.assertLess(pages, 10)
                ok, res = mcp.call(
                    "get_messages",
                    **selector,
                    start=1,
                    end=20,
                    offset=offset,
                    limit=50,
                    max_response_chars=500,
                )
                self.assertTrue(ok, res)
                self.assertEqual(res["total"], len(bodies))
                collected.extend(item["content"] for item in res["items"])
                if not res["truncated"]:
                    self.assertNotIn("continuation", res)
                    break
                self.assertEqual(res["continuation"]["mode"], "message_page")
                offset = res["next_offset"]
            self.assertGreater(pages, 1)
            self.assertEqual(collected, bodies)


if __name__ == "__main__":
    unittest.main()
