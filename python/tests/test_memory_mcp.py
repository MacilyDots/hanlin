"""Shared authoritative memory MCP read and isolated proposal queue tests."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import unittest

from service_fixtures import CONVERSATION, SOURCE, fake_sources
from service_harness import Harness, temporary_run, write_json


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _sample_memory_store(conversation_id: str, source_id: str) -> dict:
    return {
        "version": 1,
        "epoch": 1,
        "entries": [
            {
                "id": "mem-approved-rule",
                "logicalId": "mem-approved-rule",
                "layer": "M4",
                "kind": "Rule",
                "type": "Rule",
                "scope": "project",
                "projectId": "project-dsh",
                "sessionId": "session-other-1",
                "title": "禁止未经确认修改生产发布目录",
                "content": "所有生产发布目录变更必须经由版本化升级脚本与备份回执。",
                "source": {"kind": "manual", "ref": "hanlin-service/dsh/dsh-auto"},
                "actor": "user",
                "lifecycle": "Active",
                "verification": "Verified",
                "approval": "Approved",
                "approvedBy": "user",
                "status": "active",
                "verified": "verified",
                "version": 1,
                "locked": True,
                "createdAt": 1700000000000,
                "updatedAt": 1700000001000,
                "validAt": 1700000000000,
            },
            {
                "id": "mem-approved-fact",
                "logicalId": "mem-approved-fact",
                "layer": "M2",
                "kind": "Fact",
                "type": "Fact",
                "scope": "project",
                "projectId": "hanlin-service",
                "sessionId": conversation_id,
                "title": "翰林服务采用无常驻进程架构",
                "content": "联系方式 user@example.com 已脱敏；hanlin-service 采用按需 stdio MCP 退出零残留。",
                "source": {
                    "kind": "session_ref",
                    "sessionId": conversation_id,
                    "ref": f"hanlin-service/chatgpt_official/{source_id}",
                },
                "actor": "model",
                "lifecycle": "Active",
                "verification": "Verified",
                "approval": "Approved",
                "approvedBy": "user",
                "status": "active",
                "verified": "verified",
                "version": 1,
                "locked": False,
                "createdAt": 1700000002000,
                "updatedAt": 1700000003000,
                "validAt": 1700000002000,
            },
            {
                "id": "mem-pending-candidate",
                "logicalId": "mem-pending-candidate",
                "layer": "M2",
                "kind": "Fact",
                "type": "Fact",
                "scope": "project",
                "projectId": "project-dsh",
                "sessionId": "session-pending",
                "title": "未批准的待审候选",
                "content": "PENDING_SECRET_MARKER 不应暴露给外部 Agent。",
                "source": {"kind": "manual"},
                "actor": "model",
                "lifecycle": "Draft",
                "verification": "Unverified",
                "approval": "Pending",
                "approvedBy": None,
                "status": "candidate",
                "verified": "unverified",
                "version": 1,
                "locked": False,
                "createdAt": 1700000004000,
                "updatedAt": 1700000004000,
                "validAt": 1700000004000,
            },
            {
                "id": "mem-unauthorized-project",
                "logicalId": "mem-unauthorized-project",
                "layer": "M2",
                "kind": "Fact",
                "type": "Fact",
                "scope": "project",
                "projectId": "hanlin-case001",
                "sessionId": "session-case001",
                "title": "历史实验项目记忆",
                "content": "UNAUTH_PROJECT_MARKER 不应出现在授权白名单内。",
                "source": {"kind": "manual"},
                "actor": "user",
                "lifecycle": "Active",
                "verification": "Verified",
                "approval": "Approved",
                "approvedBy": "user",
                "status": "active",
                "verified": "verified",
                "version": 1,
                "locked": False,
                "createdAt": 1700000005000,
                "updatedAt": 1700000005000,
                "validAt": 1700000005000,
            },
            {
                "id": "mem-superseded",
                "logicalId": "mem-superseded",
                "layer": "M3",
                "kind": "Decision",
                "type": "Decision",
                "scope": "project",
                "projectId": "project-dsh",
                "sessionId": "session-old",
                "title": "已替代旧决策",
                "content": "SUPERSEDED_MARKER 已过期不应被外部 Agent 读到。",
                "source": {"kind": "manual"},
                "actor": "user",
                "lifecycle": "Superseded",
                "verification": "Verified",
                "approval": "Approved",
                "approvedBy": "user",
                "status": "superseded",
                "verified": "verified",
                "version": 1,
                "locked": False,
                "createdAt": 1700000006000,
                "updatedAt": 1700000006000,
                "validAt": 1700000006000,
            },
        ],
        "audit": [],
    }


class MemoryMcpTests(unittest.TestCase):
    def setUp(self):
        temp = temporary_run()
        self.h = Harness(temp.name)
        self.addCleanup(temp.cleanup)

    def _prepare_configured(self) -> tuple[Path, Path]:
        fake_sources(self.h)
        memory_file = self.h.root / "hanlin-pilot" / "memory.json"
        memory_file.parent.mkdir(parents=True, exist_ok=True)
        write_json(memory_file, _sample_memory_store(CONVERSATION, SOURCE))
        queue_dir = self.h.data / "memory-proposals"
        cfg = json.loads(self.h.config.read_bytes())
        cfg["strict_scope"] = True
        for row in cfg["sources"]:
            row["project_id"] = "permitted-project"
            row["conversation_id"] = row.get("conversation_id") or "unlisted-chat"
            if row["provider"].startswith("chatgpt_"):
                row["sha256"] = _sha256(Path(row["path"]))
        cfg["memory_store"] = {
            "path": str(memory_file),
            "allowed_projects": ["project-dsh", "hanlin-service"],
            "proposal_queue_dir": str(queue_dir),
        }
        write_json(self.h.config, cfg)
        self.h.cli("init")
        self.assertEqual(self.h.cli("scan")["failed"], 0)
        return memory_file, queue_dir

    def test_unconfigured_memory_store_fails_closed(self):
        fake_sources(self.h)
        self.h.cli("init")
        with self.h.mcp() as mcp:
            mcp.initialize()
            ok, result = mcp.call("list_memories")
            self.assertFalse(ok)
            self.assertEqual(result["error"]["code"], "MEMORY_NOT_CONFIGURED")
            health = mcp.call("get_service_health")[1]
            self.assertEqual(health["memory_store"], {"configured": False})

    def test_corrupt_memory_store_fails_closed(self):
        memory_file, _ = self._prepare_configured()
        memory_file.write_text("{not-json", encoding="utf-8")
        with self.h.mcp("--read-only", project="permitted-project") as mcp:
            mcp.initialize()
            ok, result = mcp.call("list_memories")
            self.assertFalse(ok)
            self.assertEqual(result["error"]["code"], "MEMORY_UNAVAILABLE")

    def test_read_only_and_allow_propose_tool_visibility_and_boundaries(self):
        memory_file, queue_dir = self._prepare_configured()
        before_sha = _sha256(memory_file)

        # 1. Pure --read-only hides both refresh_source and propose_memory
        with self.h.mcp("--read-only", project="permitted-project") as mcp:
            mcp.initialize()
            tools = {t["name"]: t for t in mcp.request("tools/list")["result"]["tools"]}
            self.assertNotIn("refresh_source", tools)
            self.assertNotIn("propose_memory", tools)
            self.assertTrue({"list_memories", "search_memories", "get_memory"} <= set(tools))
            self.assertTrue(all(t["annotations"]["readOnlyHint"] is True for t in tools.values()))

            ok, denied = mcp.call(
                "propose_memory",
                project_id="project-dsh",
                layer="M2",
                kind="Fact",
                title="尝试绕过",
                content="只读模式不允许提交",
            )
            self.assertFalse(ok)
            self.assertEqual(denied["error"]["code"], "PROPOSE_DISABLED")

            # list_memories exposes ONLY approved active memories in allowed_projects
            ok, listed = mcp.call("list_memories")
            self.assertTrue(ok, listed)
            self.assertEqual(listed["total"], 2)
            self.assertEqual([item["id"] for item in listed["items"]], ["mem-approved-rule", "mem-approved-fact"])
            self.assertNotIn("PENDING_SECRET_MARKER", json.dumps(listed, ensure_ascii=False))
            self.assertNotIn("UNAUTH_PROJECT_MARKER", json.dumps(listed, ensure_ascii=False))
            self.assertNotIn("SUPERSEDED_MARKER", json.dumps(listed, ensure_ascii=False))
            # Email should be redacted
            self.assertNotIn("user@example.com", listed["items"][1]["content"])
            self.assertIn("[已脱敏/", listed["items"][1]["content"])

            # Filter by project / layer / kind
            ok, filtered = mcp.call("list_memories", project_id="project-dsh", layer="M4", kind="Rule")
            self.assertTrue(ok)
            self.assertEqual(filtered["total"], 1)
            self.assertEqual(filtered["items"][0]["id"], "mem-approved-rule")

            # Unauthorized project is ACCESS_DENIED, not empty success
            ok, unauth_proj = mcp.call("list_memories", project_id="hanlin-case001")
            self.assertFalse(ok)
            self.assertEqual(unauth_proj["error"]["code"], "ACCESS_DENIED")

            # search_memories ranks match accurately
            ok, searched = mcp.call("search_memories", query="按需 stdio MCP")
            self.assertTrue(ok, searched)
            self.assertEqual(searched["total"], 1)
            self.assertEqual(searched["items"][0]["id"], "mem-approved-fact")

            # get_memory returns evidence_hint for approved item and ACCESS_DENIED for pending/unauthorized
            ok, detail = mcp.call("get_memory", memory_id="mem-approved-fact")
            self.assertTrue(ok, detail)
            self.assertEqual(
                detail["evidence_hint"],
                {"provider": "chatgpt_official", "source_id": SOURCE, "conversation_id": CONVERSATION},
            )
            for forbidden_id in ("mem-pending-candidate", "mem-unauthorized-project", "mem-superseded", "mem-missing"):
                ok, err = mcp.call("get_memory", memory_id=forbidden_id)
                self.assertFalse(ok)
                self.assertEqual(err["error"]["code"], "ACCESS_DENIED")

            # Revoking the underlying source immediately hides the memory derived from it
            self.h.cli("revoke", "--provider", "chatgpt_official", "--source-id", SOURCE)
            ok, after_revoke = mcp.call("list_memories")
            self.assertTrue(ok)
            self.assertEqual([item["id"] for item in after_revoke["items"]], ["mem-approved-rule"])
            ok, err = mcp.call("get_memory", memory_id="mem-approved-fact")
            self.assertFalse(ok)
            self.assertEqual(err["error"]["code"], "ACCESS_DENIED")

        # 2. --read-only --allow-propose keeps refresh_source hidden and exposes propose_memory
        with self.h.mcp("--read-only", "--allow-propose", project="permitted-project") as mcp:
            mcp.initialize()
            tools = {t["name"]: t for t in mcp.request("tools/list")["result"]["tools"]}
            self.assertNotIn("refresh_source", tools)
            self.assertIn("propose_memory", tools)
            self.assertFalse(tools["propose_memory"]["annotations"]["readOnlyHint"])

            # Invalid layer/kind rejected
            ok, bad_kind = mcp.call(
                "propose_memory",
                project_id="project-dsh",
                layer="M4",
                kind="Fact",
                title="非法组合",
                content="M4 只允许 Rule",
            )
            self.assertFalse(ok)
            self.assertEqual(bad_kind["error"]["code"], "INVALID_ARGUMENT")

            # Unauthorized project rejected
            ok, bad_proj = mcp.call(
                "propose_memory",
                project_id="hanlin-case001",
                layer="M2",
                kind="Fact",
                title="越权项目",
                content="不允许写入未授权项目",
            )
            self.assertFalse(ok)
            self.assertEqual(bad_proj["error"]["code"], "ACCESS_DENIED")

            # Valid proposal writes to isolated queue without touching memory.json
            ok, proposed = mcp.call(
                "propose_memory",
                project_id="project-dsh",
                layer="M2",
                kind="Fact",
                title="Codex 与反重力共享翰林只读记忆",
                content="外部 Agent 通过 hanlin-service MCP 读取已批准记忆，并通过隔离队列提交待审候选。",
                rationale="跨端共享长期架构约定",
                agent_name="codex",
            )
            self.assertTrue(ok, proposed)
            self.assertFalse(proposed["duplicate"])
            self.assertFalse(proposed["auto_approved"])
            self.assertEqual(proposed["status"], "queued_pending")
            self.assertEqual(proposed["approval"], "Pending")
            proposal_file = queue_dir / f"{proposed['proposal_id']}.json"
            self.assertTrue(proposal_file.is_file())
            stored = json.loads(proposal_file.read_text(encoding="utf-8"))
            self.assertEqual(stored["status"], "queued")
            self.assertEqual(stored["agent_name"], "codex")
            self.assertEqual(stored["project_id"], "project-dsh")

            # Identical proposal is idempotent
            ok, dup = mcp.call(
                "propose_memory",
                project_id="project-dsh",
                layer="M2",
                kind="Fact",
                title="Codex 与反重力共享翰林只读记忆",
                content="外部 Agent 通过 hanlin-service MCP 读取已批准记忆，并通过隔离队列提交待审候选。",
                agent_name="codex",
            )
            self.assertTrue(ok, dup)
            self.assertTrue(dup["duplicate"])
            self.assertEqual(dup["proposal_id"], proposed["proposal_id"])

            # Existing approved memory content is detected as duplicate
            ok, dup_store = mcp.call(
                "propose_memory",
                project_id="project-dsh",
                layer="M4",
                kind="Rule",
                title="重复规则",
                content="所有生产发布目录变更必须经由版本化升级脚本与备份回执。",
                agent_name="codex",
            )
            self.assertTrue(ok, dup_store)
            self.assertTrue(dup_store["duplicate"])
            self.assertEqual(dup_store["existing_memory_id"], "mem-approved-rule")

        # Crucial invariant: memory.json bytes were never modified by hanlin-service
        self.assertEqual(_sha256(memory_file), before_sha)


if __name__ == "__main__":
    unittest.main()
