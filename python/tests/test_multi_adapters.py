"""Unit tests for the 5 newly added standalone read-only adapters.

Covers: claude_code, gemini_cli, cline, claude_export, cursor.
"""

from __future__ import annotations

import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from zipfile import ZipFile

from hanlin_service.adapters import inspect_source, read_groups, registered_providers
from hanlin_service.service import Service
from hanlin_service.vault import atomic_json


class MultiAdaptersTests(unittest.TestCase):
    def test_all_new_providers_registered(self) -> None:
        providers = set(registered_providers())
        for name in ("claude_code", "gemini_cli", "cline", "claude_export", "cursor"):
            self.assertIn(name, providers)

    def test_claude_code_adapter_and_sidechain_filter(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cid = "11111111-2222-3333-4444-555555555555"
            path = Path(tmp) / f"{cid}.jsonl"
            events = [
                {
                    "type": "user",
                    "sessionId": cid,
                    "uuid": "u1",
                    "parentUuid": None,
                    "timestamp": "2026-12-31T10:00:00Z",
                    "message": {"role": "user", "content": "请总结项目架构"},
                },
                {
                    "type": "assistant",
                    "sessionId": cid,
                    "uuid": "s1",
                    "isSidechain": True,
                    "timestamp": "2026-12-31T10:00:01Z",
                    "message": {"role": "assistant", "content": [{"type": "text", "text": "sidechain noise"}]},
                },
                {
                    "type": "assistant",
                    "sessionId": cid,
                    "uuid": "a1",
                    "parentUuid": "u1",
                    "timestamp": "2026-12-31T10:00:05Z",
                    "message": {"role": "assistant", "content": [{"type": "text", "text": "对外统一王朝协议，对内双内核解耦。"}]},
                },
            ]
            path.write_text("\n".join(json.dumps(e, ensure_ascii=False) for e in events) + "\n", encoding="utf-8")
            rule = {"provider": "claude_code", "path": str(path), "conversation_id": cid, "permission_scope": "local_audit"}

            info = inspect_source(rule)
            self.assertEqual(info["status"], "ok")
            groups = list(read_groups(rule))
            self.assertEqual(len(groups), 1)
            gcid, _, _, rows = groups[0]
            rows = list(rows)
            self.assertEqual(gcid, cid)
            self.assertEqual(len(rows), 2)
            self.assertEqual(rows[0]["role"], "human")
            self.assertEqual(rows[1]["role"], "assistant")
            self.assertEqual(rows[1]["parent_message_id"], "u1")

    def test_gemini_cli_adapter(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "session-gem-001.json"
            payload = {
                "sessionId": "gem-001",
                "summary": "Gemini CLI Demo",
                "messages": [
                    {"id": "m1", "type": "user", "content": "Hello Gemini", "timestamp": "2026-12-31T10:00:00Z"},
                    {"id": "m2", "type": "gemini", "content": [{"text": "Hi there!"}], "timestamp": "2026-12-31T10:00:02Z"},
                ],
            }
            path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            rule = {"provider": "gemini_cli", "path": str(path), "conversation_id": "gem-001", "permission_scope": "local_audit"}

            self.assertEqual(inspect_source(rule)["format"], "gemini_cli_json")
            cid, title, _, rows = list(read_groups(rule))[0]
            rows = list(rows)
            self.assertEqual(cid, "gem-001")
            self.assertEqual(title, "Gemini CLI Demo")
            self.assertEqual([r["role"] for r in rows], ["human", "assistant"])

    def test_cline_adapter(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            task_id = "1735640000000"
            task_dir = Path(tmp) / task_id
            task_dir.mkdir(parents=True)
            path = task_dir / "api_conversation_history.json"
            rows = [
                {"role": "user", "ts": 1735640000000, "content": [{"type": "text", "text": "Fix the bug"}]},
                {"role": "assistant", "ts": 1735640005000, "content": [{"type": "text", "text": "Checking files now."}]},
            ]
            path.write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
            rule = {"provider": "cline", "path": str(path), "conversation_id": task_id, "permission_scope": "local_audit"}

            self.assertEqual(inspect_source(rule)["format"], "cline_json")
            cid, _, _, msgs = list(read_groups(rule))[0]
            msgs = list(msgs)
            self.assertEqual(cid, task_id)
            self.assertEqual([m["role"] for m in msgs], ["human", "assistant"])

    def test_claude_export_zip_adapter(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            zip_path = Path(tmp) / "claude-export.zip"
            conversations = [
                {
                    "uuid": "conv-claude-1",
                    "name": "Architecture Chat",
                    "chat_messages": [
                        {"uuid": "cm1", "sender": "human", "text": "What is Hanlin?", "created_at": "2026-12-31T10:00:00Z"},
                        {"uuid": "cm2", "sender": "assistant", "text": "Local verifiable memory.", "created_at": "2026-12-31T10:00:03Z"},
                    ],
                }
            ]
            with ZipFile(zip_path, "w") as zf:
                zf.writestr("conversations.json", json.dumps(conversations, ensure_ascii=False))
            rule = {"provider": "claude_export", "path": str(zip_path), "permission_scope": "local"}

            self.assertEqual(inspect_source(rule)["format"], "claude_export_zip")
            cid, title, _, msgs = list(read_groups(rule))[0]
            msgs = list(msgs)
            self.assertEqual(cid, "conv-claude-1")
            self.assertEqual(title, "Architecture Chat")
            self.assertEqual([m["role"] for m in msgs], ["human", "assistant"])

    def test_cursor_sqlite_multi_layout_adapter(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "state.vscdb"
            conn = sqlite3.connect(db_path)
            conn.execute("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)")
            conn.execute("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)")
            conn.execute(
                "INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)",
                (
                    "composerData:comp-1",
                    json.dumps({
                        "composerId": "comp-1",
                        "name": "Composer Session",
                        "conversation": [
                            {"bubbleId": "b1", "type": 1, "text": "Refactor module", "createdAt": 1735640000000},
                            {"bubbleId": "b2", "type": 2, "text": "Done refactoring.", "createdAt": 1735640005000},
                        ],
                    }),
                ),
            )
            conn.execute(
                "INSERT INTO ItemTable (key, value) VALUES (?, ?)",
                (
                    "workbench.panel.aichat.view.aichat.chatdata",
                    json.dumps({
                        "tabs": [
                            {
                                "tabId": "tab-1",
                                "chatTitle": "Legacy Chat",
                                "bubbles": [
                                    {"id": "lb1", "type": "user", "text": "Explain FTS5"},
                                    {"id": "lb2", "type": "ai", "text": "SQLite full-text search."},
                                ],
                            }
                        ]
                    }),
                ),
            )
            conn.execute(
                "INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)",
                (
                    "composerData:comp-split",
                    json.dumps({
                        "composerId": "comp-split",
                        "name": "Cursor 0.45+ Split Composer",
                        "fullConversationHeadersOnly": [
                            {"bubbleId": "z-first", "type": 1},
                            {"bubbleId": "a-second", "type": 2},
                        ],
                    }),
                ),
            )
            conn.execute(
                "INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)",
                (
                    "bubbleId:comp-split:a-second",
                    json.dumps({"bubbleId": "a-second", "type": 2, "text": "Second reply"}),
                ),
            )
            conn.execute(
                "INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)",
                (
                    "bubbleId:comp-split:z-first",
                    json.dumps({"bubbleId": "z-first", "type": 1, "text": "First prompt"}),
                ),
            )
            conn.commit()
            conn.close()

            rule = {"provider": "cursor", "path": str(db_path), "permission_scope": "local_audit"}
            self.assertEqual(inspect_source(rule)["format"], "cursor_vscdb")
            sessions = {cid: (title, list(msgs)) for cid, title, _, msgs in read_groups(rule)}
            self.assertIn("comp-1", sessions)
            self.assertIn("comp-split", sessions)
            self.assertIn("tab-1", sessions)
            self.assertEqual([m["role"] for m in sessions["comp-1"][1]], ["human", "assistant"])
            self.assertEqual([m["content"] for m in sessions["comp-split"][1]], ["First prompt", "Second reply"])
            self.assertEqual([m["role"] for m in sessions["tab-1"][1]], ["human", "assistant"])

    def test_service_scan_and_search_across_all_5_new_adapters(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data_root = root / "hanlin-data"
            config_path = data_root / "config.json"

            # 1. claude_code
            cc_cid = "cc-sess-01"
            cc_path = root / f"{cc_cid}.jsonl"
            cc_path.write_text(
                json.dumps({
                    "type": "user", "sessionId": cc_cid, "uuid": "u1",
                    "message": {"role": "user", "content": "ClaudeCodeUniqueToken alpha"},
                }) + "\n",
                encoding="utf-8",
            )
            # 2. gemini_cli
            gem_path = root / "session-gem-99.json"
            gem_path.write_text(
                json.dumps({
                    "sessionId": "gem-99",
                    "messages": [{"id": "g1", "type": "user", "content": "GeminiCliUniqueToken beta"}],
                }),
                encoding="utf-8",
            )
            # 3. cline
            cline_dir = root / "1735640001234"
            cline_dir.mkdir()
            cline_path = cline_dir / "api_conversation_history.json"
            cline_path.write_text(
                json.dumps([{"role": "user", "content": "ClineUniqueToken gamma"}]),
                encoding="utf-8",
            )
            # 4. claude_export
            ce_path = root / "claude.zip"
            with ZipFile(ce_path, "w") as zf:
                zf.writestr("conversations.json", json.dumps([{
                    "uuid": "ce-1", "name": "CE",
                    "chat_messages": [{"uuid": "m1", "sender": "human", "text": "ClaudeExportUniqueToken delta"}],
                }]))
            # 5. cursor
            cur_path = root / "state.vscdb"
            conn = sqlite3.connect(cur_path)
            conn.execute("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)")
            conn.execute(
                "INSERT INTO cursorDiskKV VALUES (?, ?)",
                ("composerData:cur-1", json.dumps({
                    "composerId": "cur-1",
                    "conversation": [{"bubbleId": "b1", "type": 1, "text": "CursorUniqueToken epsilon"}],
                })),
            )
            conn.commit()
            conn.close()

            data_root.mkdir()
            atomic_json(config_path, {
                "strict_scope": False,
                "metrics": False,
                "sources": [
                    {"provider": "claude_code", "source_id": "cc-1", "project_id": "p1", "conversation_id": cc_cid, "permission_scope": "local_audit", "path": str(cc_path)},
                    {"provider": "gemini_cli", "source_id": "gem-1", "project_id": "p1", "permission_scope": "local_audit", "path": str(gem_path)},
                    {"provider": "cline", "source_id": "cl-1", "project_id": "p1", "conversation_id": "1735640001234", "permission_scope": "local_audit", "path": str(cline_path)},
                    {"provider": "claude_export", "source_id": "ce-1", "project_id": "p1", "permission_scope": "local", "path": str(ce_path)},
                    {"provider": "cursor", "source_id": "cur-1", "project_id": "p1", "permission_scope": "local_audit", "path": str(cur_path)},
                ],
            })

            svc = Service(data_root, config_path, None, require_strict=False)
            svc.call("init", {})
            scan = svc.call("scan", {})
            self.assertEqual(scan["failed"], 0)
            self.assertEqual(len(scan["items"]), 5)

            for token, expected_provider in (
                ("ClaudeCodeUniqueToken", "claude_code"),
                ("GeminiCliUniqueToken", "gemini_cli"),
                ("ClineUniqueToken", "cline"),
                ("ClaudeExportUniqueToken", "claude_export"),
                ("CursorUniqueToken", "cursor"),
            ):
                hits = svc.call("search_messages", {"query": token, "include_preview": True})["items"]
                self.assertEqual(len(hits), 1, f"missing hit for {expected_provider}")
                self.assertEqual(hits[0]["provider"], expected_provider)
                ev = svc.call("trace_evidence", {
                    "provider": expected_provider,
                    "source_id": hits[0]["source_id"],
                    "conversation_id": hits[0]["conversation_id"],
                    "node_key": hits[0]["node_key"],
                })
                self.assertTrue(ev["original_text_verified"])


if __name__ == "__main__":
    unittest.main()
