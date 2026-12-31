"""Tests for the read-only get_project_handoff MCP tool."""

from __future__ import annotations

import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

from service_harness import ROOT, Harness, write_json

if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def _write_memory_json(path: Path) -> None:
    payload = {
        "version": 1,
        "entries": [
            {
                "id": "mem-m3-001",
                "logicalId": "mem-m3-001",
                "projectId": "project-dsh",
                "layer": "M3",
                "kind": "Decision",
                "title": "跨端交接归口",
                "content": "跨端交接通过 hanlin-service 只读 MCP 按需拉取，产物位于 C:\\workspace\\hanlin\\Agent\\hanlin-app",
                "status": "active",
                "lifecycle": "Active",
                "approval": "Approved",
                "approvedBy": "user",
                "verification": "Verified",
                "version": 1,
                "createdAt": 1766570000000,
                "updatedAt": 1766570000000,
                "validAt": 1766570000000,
            },
            {
                "id": "mem-m1-001",
                "logicalId": "mem-m1-001",
                "projectId": "project-dsh",
                "layer": "M1",
                "kind": "Claim",
                "title": "接入新工具",
                "content": "为跨端参谋预设放行 get_project_handoff 只读工具",
                "status": "active",
                "lifecycle": "Active",
                "approval": "Approved",
                "approvedBy": "user",
                "verification": "Verified",
                "version": 1,
                "createdAt": 1766571000000,
                "updatedAt": 1766571000000,
                "validAt": 1766571000000,
            },
            {
                "id": "mem-cand-001",
                "logicalId": "mem-cand-001",
                "projectId": "project-dsh",
                "layer": "M2",
                "kind": "Fact",
                "title": "待审核候选",
                "content": "这是一条尚未批准的候选记忆",
                "status": "candidate",
                "lifecycle": "Draft",
                "approval": "Pending",
                "approvedBy": None,
                "verification": "Unverified",
                "version": 1,
                "createdAt": 1766572000000,
                "updatedAt": 1766572000000,
                "validAt": 1766572000000,
            },
            {
                "id": "mem-unauth-001",
                "logicalId": "mem-unauth-001",
                "projectId": "secret-project",
                "layer": "M2",
                "kind": "Fact",
                "title": "未授权项目",
                "content": "UNAUTH_PROJECT_SECRET_CONTENT",
                "status": "active",
                "lifecycle": "Active",
                "approval": "Approved",
                "approvedBy": "user",
                "verification": "Verified",
                "version": 1,
                "createdAt": 1766573000000,
                "updatedAt": 1766573000000,
                "validAt": 1766573000000,
            },
        ],
    }
    write_json(path, payload)


class ProjectHandoffTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="hanlin-ph-")
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        svc_dir = self.root / "svc"
        svc_dir.mkdir(parents=True)
        self.h = Harness(svc_dir)
        self.dsh_dir = self.root / "--C-workspace-hanlin--"
        self.ag_dir = self.root / "ag-brain"
        self.ag_conv_dir = self.root / "ag-conv"
        self.missing_codex_dir = self.root / "codex-does-not-exist"
        self.dsh_dir.mkdir(parents=True)
        self.ag_dir.mkdir(parents=True)
        self.ag_conv_dir.mkdir(parents=True)
        self.queue_dir = self.root / "proposals"
        self.queue_dir.mkdir(parents=True)
        write_json(self.queue_dir / "prop-001.json", {"id": "prop-001", "projectId": "project-dsh"})
        self.mem_path = self.root / "memory.json"
        _write_memory_json(self.mem_path)

        # Create minimal static sources (dot + chatgpt) to ensure they never enter active_clients
        dot_file = self.root / "dot.md"
        dot_file.write_text("DOT_SECRET_ROOM_CONTENT\n", encoding="utf-8")
        gpt_file = self.root / "gpt.json"
        write_json(gpt_file, [{"id": "gpt-conv-1", "title": "GPT Export", "mapping": {}}])

        cfg = {
            "strict_scope": True,
            "metrics": False,
            "memory_store": {
                "path": str(self.mem_path),
                "allowed_projects": ["project-dsh", "hanlin-service"],
                "proposal_queue_dir": str(self.queue_dir),
            },
            "sources": [
                {
                    "provider": "dot",
                    "source_id": "dot-static",
                    "project_id": "hanlin-research",
                    "conversation_id": "dot-room-1",
                    "permission_scope": "local_audit",
                    "path": str(dot_file),
                },
            ],
            "discovery": [
                {
                    "provider": "dsh",
                    "source_id": "dsh-auto",
                    "project_id": "hanlin-research",
                    "permission_scope": "local_audit",
                    "workspace": "C:\\workspace\\hanlin",
                    "session_root": str(self.dsh_dir),
                },
                {
                    "provider": "antigravity",
                    "source_id": "ag-auto",
                    "project_id": "hanlin-research",
                    "permission_scope": "local_audit",
                    "workspaces": ["C:\\workspace\\hanlin"],
                    "brain_root": str(self.ag_dir),
                    "conversations_root": str(self.ag_conv_dir),
                },
                {
                    "provider": "codex",
                    "source_id": "codex-auto",
                    "project_id": "hanlin-research",
                    "permission_scope": "local_audit",
                    "workspaces": ["C:\\workspace\\hanlin"],
                    "sessions_root": str(self.missing_codex_dir),
                },
            ],
        }
        write_json(self.h.config, cfg)
        self.h.cli("init")
        self._seed_archive()

    def _seed_archive(self) -> None:
        state = json.loads((self.h.data / "state.json").read_bytes())["payload"]
        db_path = self.h.data / "normalized" / state["generation"] / "archive.sqlite3"
        # Use direct binding hashes matching load_authorization for synthetic non-discovered sources
        # Add two explicit non-dot sources so access.select() includes them deterministically.
        dsh_src = self.dsh_dir / "session-1.jsonl"
        dsh_src.write_text('{"type":"user","content":"hello"}\n', encoding="utf-8")
        ag_src = self.ag_dir / "ag-1.jsonl"
        ag_src.write_text('{"type":"user","content":"world"}\n', encoding="utf-8")

        cfg = json.loads(self.h.config.read_bytes().decode("utf-8"))
        cfg["sources"].extend(
            [
                {
                    "provider": "dsh",
                    "source_id": "dsh-live-1",
                    "project_id": "hanlin-research",
                    "conversation_id": "conv-dsh-1",
                    "permission_scope": "local_audit",
                    "path": str(dsh_src),
                },
                {
                    "provider": "antigravity",
                    "source_id": "ag-live-1",
                    "project_id": "hanlin-research",
                    "conversation_id": "conv-ag-1",
                    "permission_scope": "local_audit",
                    "path": str(ag_src),
                },
            ]
        )
        write_json(self.h.config, cfg)

        from hanlin_service.access import load_authorization

        rules, _ = load_authorization(self.h.config)
        by_sid = {r["source_id"]: r["binding"] for r in rules}
        conn = sqlite3.connect(db_path)
        try:
            conn.execute(
                "INSERT INTO bindings VALUES (?, ?, ?, ?)",
                (by_sid["dsh-live-1"], "dsh", "dsh-live-1", "hanlin-research"),
            )
            conn.execute(
                "INSERT INTO bindings VALUES (?, ?, ?, ?)",
                (by_sid["ag-live-1"], "antigravity", "ag-live-1", "hanlin-research"),
            )
            conn.execute(
                "INSERT INTO bindings VALUES (?, ?, ?, ?)",
                (by_sid["dot-static"], "dot", "dot-static", "hanlin-research"),
            )
            conn.execute(
                "INSERT INTO conversations VALUES (?, ?, ?)",
                (by_sid["dsh-live-1"], "conv-dsh-1", "DSH 实现 get_project_handoff"),
            )
            conn.execute(
                "INSERT INTO conversations VALUES (?, ?, ?)",
                (by_sid["ag-live-1"], "conv-ag-1", "AG 跨端复核 0.5.1"),
            )
            conn.execute(
                "INSERT INTO conversations VALUES (?, ?, ?)",
                (by_sid["dot-static"], "dot-room-1", "DOT_SECRET_TITLE"),
            )
            conn.execute(
                """INSERT INTO revisions(id, binding, conversation_id, node_key, role, timestamp, seq, main_seq,
                   content, source_reference, signature, revision, is_head, redactions)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    1,
                    by_sid["dsh-live-1"],
                    "conv-dsh-1",
                    "n1",
                    "human",
                    "2026-12-24T12:00:00+00:00",
                    1,
                    1,
                    f"已落盘 C:\\\\workspace\\\\hanlin\\\\Agent\\\\hanlin-app\\\\hanlin_service\\\\project_handoff.py，噪音 C:\\workspace\\hanlin\\Agent\\hanlin-ops\\_tmp\\x.json 与裸根 {Path.home()}，勿动 C:\\Users\\demo-user\\.dsh\\.credentials.yaml 和 C:\\workspace\\hanlin\\.env",
                    "{}",
                    "sig1",
                    1,
                    1,
                    "{}",
                ),
            )
            conn.execute(
                """INSERT INTO revisions(id, binding, conversation_id, node_key, role, timestamp, seq, main_seq,
                   content, source_reference, signature, revision, is_head, redactions)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    2,
                    by_sid["dsh-live-1"],
                    "conv-dsh-1",
                    "n2",
                    "assistant",
                    "2026-12-24T12:05:00+00:00",
                    2,
                    2,
                    "api_key=sk-1234567890abcdef123456 绝不泄露，正常文件 C:\\workspace\\hanlin\\Agent\\hanlin-app\\hanlin_service\\mcp.py",
                    "{}",
                    "sig2",
                    1,
                    1,
                    "{}",
                ),
            )
            conn.execute(
                """INSERT INTO revisions(id, binding, conversation_id, node_key, role, timestamp, seq, main_seq,
                   content, source_reference, signature, revision, is_head, redactions)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    3,
                    by_sid["ag-live-1"],
                    "conv-ag-1",
                    "n1",
                    "human",
                    "2026-12-24T13:30:00+00:00",
                    1,
                    1,
                    "AG 端确认 C:\\workspace\\hanlin\\Agent\\hanlin-ops\\open-hanlin-ui.cmd 回归通过",
                    "{}",
                    "sig3",
                    1,
                    1,
                    "{}",
                ),
            )
            conn.execute(
                """INSERT INTO revisions(id, binding, conversation_id, node_key, role, timestamp, seq, main_seq,
                   content, source_reference, signature, revision, is_head, redactions)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    4,
                    by_sid["dot-static"],
                    "dot-room-1",
                    "n1",
                    "unknown",
                    "2026-12-24T23:59:00+00:00",
                    1,
                    1,
                    "DOT_SECRET_BODY_MUST_NEVER_LEAK C:\\workspace\\hanlin\\Agent\\dot-secret.txt",
                    "{}",
                    "sig4",
                    1,
                    1,
                    "{}",
                ),
            )
            conn.commit()
        finally:
            conn.close()

    def test_readonly_mcp_exposes_tool_and_aggregates_safely(self):
        mem_before = self.mem_path.read_bytes()
        state = json.loads((self.h.data / "state.json").read_bytes())["payload"]
        db_dir = self.h.data / "normalized" / state["generation"]
        db_files_before = sorted(p.name for p in db_dir.iterdir())

        with self.h.mcp("--read-only", project="hanlin-research") as mcp:
            mcp.initialize()
            tools = {t["name"]: t for t in mcp.request("tools/list")["result"]["tools"]}
            self.assertIn("get_project_handoff", tools)
            self.assertTrue(tools["get_project_handoff"]["annotations"]["readOnlyHint"])
            self.assertFalse(tools["get_project_handoff"]["inputSchema"]["additionalProperties"])

            # 1) 零参数汇总
            ok, res = mcp.call("get_project_handoff")
            self.assertTrue(ok, res)
            self.assertEqual(res["scope"], "all")

            # 动态活跃端：只含实际存在目录的 dsh + antigravity，不含不存在的 codex，也不含 dot / chatgpt
            client_providers = {c["provider"] for c in res["active_clients"]}
            self.assertEqual(client_providers, {"dsh", "antigravity"})
            self.assertNotIn("dot", client_providers)
            self.assertNotIn("chatgpt_official", client_providers)

            # Dot 硬隔离、未授权项目隔离、敏感路径与凭据脱敏
            serialized = json.dumps(res, ensure_ascii=False)
            self.assertNotIn("DOT_SECRET", serialized)
            self.assertNotIn("dot-secret.txt", serialized)
            self.assertNotIn("UNAUTH_PROJECT_SECRET", serialized)
            self.assertNotIn(".credentials.yaml", serialized)
            self.assertNotIn("C:\\\\workspace\\\\hanlin\\\\.env", serialized)
            self.assertNotIn("sk-1234567890", serialized)
            # 路径清洗：无双反斜杠、无 _tmp 噪音、无当前用户的主目录裸根
            all_paths = [p for g in res["archive_activity"] for p in g["key_paths"]]
            self.assertTrue(any(p.endswith("project_handoff.py") and "\\\\" not in p for p in all_paths), all_paths)
            self.assertFalse(any("_tmp" in p.lower() for p in all_paths), all_paths)
            self.assertFalse(any(p.lower() == str(Path.home()).lower() for p in all_paths), all_paths)

            # 中立 Markdown：不含写死的目标端：Dot，包含记忆锚点
            md = res["handoff_markdown"]
            self.assertIn("## 跨端项目交接｜全项目总览", md)
            self.assertNotIn("目标端：Dot", md)
            self.assertNotIn("目标端：", md)
            self.assertIn("[mem-m3-001@", md)
            self.assertIn("[mem-m1-001@", md)

            # 2) 指定 project_id + pending_candidates 含 memory.json 候选(1) + proposal_queue_dir(1) = 2
            ok_p, res_p = mcp.call("get_project_handoff", project_id="project-dsh", recent_limit=2, include_markdown=True)
            self.assertTrue(ok_p, res_p)
            self.assertEqual(res_p["scope"], "project-dsh")
            self.assertEqual(len(res_p["projects"]), 1)
            self.assertEqual(res_p["projects"][0]["pending_candidates"], 2)
            self.assertEqual(len(res_p["projects"][0]["active_tasks"]), 1)
            self.assertIn("open-hanlin-ui.cmd", json.dumps(res_p["archive_activity"], ensure_ascii=False))

            # 3) include_markdown=False
            ok_nm, res_nm = mcp.call("get_project_handoff", project_id="project-dsh", include_markdown=False)
            self.assertTrue(ok_nm, res_nm)
            self.assertNotIn("handoff_markdown", res_nm)

            # 4) 未授权项目 fail-closed
            ok_deny, res_deny = mcp.call("get_project_handoff", project_id="secret-project")
            self.assertFalse(ok_deny)
            self.assertEqual(res_deny["error"]["code"], "ACCESS_DENIED")

            # 5) 越界参数拒绝
            ok_bad, res_bad = mcp.call("get_project_handoff", recent_limit=99)
            self.assertFalse(ok_bad)
            self.assertEqual(res_bad["code"], -32602)

        # 0 写污染验证
        self.assertEqual(self.mem_path.read_bytes(), mem_before)
        self.assertEqual(sorted(p.name for p in db_dir.iterdir()), db_files_before)

    def test_revocation_filtering_and_tampered_ledger_fail_closed(self):
        # 撤权 conv-ag-1 后该会话立刻从 archive_activity 消失
        self.h.cli("revoke", "--provider", "antigravity", "--source-id", "ag-live-1", "--conversation-id", "conv-ag-1")
        with self.h.mcp("--read-only", project="hanlin-research") as mcp:
            mcp.initialize()
            ok, res = mcp.call("get_project_handoff")
            self.assertTrue(ok, res)
            serialized = json.dumps(res, ensure_ascii=False)
            self.assertNotIn("conv-ag-1", serialized)
            self.assertIn("conv-dsh-1", serialized)

        # 篡改 revocations.json 后立刻 fail-closed（STATE_INVALID）
        rev_path = self.h.data / "revocations.json"
        rev_path.write_text(rev_path.read_text(encoding="utf-8").replace('"version":1', '"version":1, "x":1'), encoding="utf-8")
        with self.h.mcp("--read-only", project="hanlin-research") as mcp:
            mcp.initialize()
            ok_t, res_t = mcp.call("get_project_handoff")
            self.assertFalse(ok_t)
            self.assertEqual(res_t["error"]["code"], "STATE_INVALID")


if __name__ == "__main__":
    unittest.main()
