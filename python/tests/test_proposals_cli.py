"""Tests for standalone pure-Python Pending proposal review CLI and module."""

from __future__ import annotations

import io
import json
from pathlib import Path
import tempfile
import unittest

from hanlin_service.onboarding import run_onboarding
from hanlin_service.proposals import (
    approve_proposal,
    list_proposals,
    proposal_history,
    reject_proposal,
    show_proposal,
    triage_proposals,
)
from hanlin_service.service import Service, ServiceError


def _write_codex_session(sessions_root: Path, workspace: Path, session_id: str) -> Path:
    day_dir = sessions_root / "2026" / "12" / "31"
    day_dir.mkdir(parents=True, exist_ok=True)
    path = day_dir / f"rollout-2026-12-31T10-00-00-{session_id}.jsonl"
    rows = [
        {
            "timestamp": "2026-12-31T10:00:00Z",
            "type": "session_meta",
            "payload": {"id": session_id, "cwd": str(workspace), "timestamp": "2026-12-31T10:00:00Z"},
        },
        {
            "timestamp": "2026-12-31T10:00:05Z",
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": "我们决定采用 WangchaoProtocol 统一 MCP 网关架构"}],
            },
        },
        {
            "timestamp": "2026-12-31T10:00:10Z",
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "已确认采用 WangchaoProtocol v1，对外统一入口，对内双内核解耦。"}],
            },
        },
    ]
    path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")
    return path


class StandaloneProposalsReviewTests(unittest.TestCase):
    def _bootstrap(self, tmp: str) -> tuple[Path, Path, Service, Service, str]:
        root = Path(tmp)
        fake_home = root / "home"
        workspace = root / "demo-ws"
        workspace.mkdir(parents=True)
        data_root = root / "hanlin-data"
        config_path = data_root / "config.json"
        session_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"

        _write_codex_session(fake_home / ".codex" / "sessions", workspace, session_id)
        (workspace / "CLAUDE.md").write_text(
            "# 规范\n"
            "- 严禁在 config.json 中保存明文 API Key\n"
            "- 架构决定：采用 WangchaoProtocol 统一 MCP 入口\n",
            encoding="utf-8",
        )

        result = run_onboarding(
            data_root=data_root,
            config_path=config_path,
            project_id="demo-proj",
            yes=True,
            home=fake_home,
            env={},
            probe_fn=lambda host, port, path: False,
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["memory_import"]["imported"], 2)

        admin_svc = Service(data_root, config_path, None, require_strict=False)
        proj_svc = Service(data_root, config_path, "demo-proj", require_strict=False)
        return data_root, config_path, admin_svc, proj_svc, session_id

    def test_list_show_approve_reject_and_memory_recall(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            _, _, admin_svc, proj_svc, _ = self._bootstrap(tmp)

            queued = list_proposals(admin_svc, status="queued")
            self.assertEqual(queued["total"], 2)
            p1, p2 = queued["items"][0]["proposal_id"], queued["items"][1]["proposal_id"]

            detail = show_proposal(admin_svc, p1, include_evidence=True)
            self.assertEqual(detail["proposal"]["proposal_id"], p1)

            # Approve without --confirm must fail closed
            with self.assertRaises(ServiceError) as ctx:
                approve_proposal(admin_svc, p1, reviewer="alice", confirm=False)
            self.assertEqual(ctx.exception.code, "CONFIRMATION_REQUIRED")

            # Approve p1 with --confirm
            approved = approve_proposal(admin_svc, p1, reviewer="alice", reason="确认有效", confirm=True)
            self.assertTrue(approved["ok"])
            self.assertTrue(approved["memory_id"].startswith("mem-"))

            # Approved memory must immediately appear in authoritative list_memories
            listed = proj_svc.call("list_memories", {"project_id": "demo-proj"})
            self.assertEqual(listed["total"], 1)
            self.assertEqual(listed["items"][0]["id"], approved["memory_id"])
            self.assertEqual(listed["items"][0]["approval"], "Approved")

            # Reject p2
            rejected = reject_proposal(admin_svc, p2, reviewer="alice", reason="暂不纳入")
            self.assertTrue(rejected["ok"])
            self.assertEqual(list_proposals(admin_svc, status="queued")["total"], 0)
            self.assertEqual(list_proposals(admin_svc, status="approved")["total"], 1)
            self.assertEqual(list_proposals(admin_svc, status="rejected")["total"], 1)

            # Audit history must record both actions
            hist = proposal_history(admin_svc)
            self.assertEqual(hist["total"], 2)
            self.assertEqual([item["action"] for item in hist["items"]], ["approve", "reject"])

    def test_approve_blocks_when_source_conversation_revoked(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            _, _, admin_svc, _, session_id = self._bootstrap(tmp)
            queued = list_proposals(admin_svc, status="queued")["items"]
            traced_item = next(item for item in queued if item["traced"])

            admin_svc.call("revoke", {"provider": "codex", "conversation_id": session_id})
            with self.assertRaises(ServiceError) as ctx:
                approve_proposal(admin_svc, traced_item["proposal_id"], reviewer="alice", confirm=True)
            self.assertEqual(ctx.exception.code, "ACCESS_DENIED")

    def test_interactive_triage_loop(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            _, _, admin_svc, proj_svc, _ = self._bootstrap(tmp)
            stdin = io.StringIO("a\nr\n不需要这条\n")
            stdout = io.StringIO()
            summary = triage_proposals(admin_svc, reviewer="alice", stdin=stdin, stdout=stdout)
            self.assertTrue(summary["ok"])
            self.assertEqual(len(summary["approved"]), 1)
            self.assertEqual(len(summary["rejected"]), 1)
            self.assertEqual(proj_svc.call("list_memories", {"project_id": "demo-proj"})["total"], 1)


if __name__ == "__main__":
    unittest.main()
